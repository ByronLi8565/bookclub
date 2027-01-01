import * as Schema from "effect/Schema";
import type { Note } from "../../../shared/types/notes.ts";
import { UNTITLED_BOOK } from "../../../shared/sources.ts";
import { isReservedTag } from "../../../shared/notes/tags.ts";
import { buildConversation, type Conversation } from "./conversation.ts";

const PropertyTerm = { kind: Schema.tag("property"), negated: Schema.Boolean };

export const NoteFilterTerm = Schema.Union([
  Schema.Struct({ kind: Schema.tag("tag"), value: Schema.String, negated: Schema.Boolean }),
  Schema.Struct({
    ...PropertyTerm,
    property: Schema.Literals(["book", "author"]),
    value: Schema.String,
  }),
  Schema.Struct({
    ...PropertyTerm,
    property: Schema.tag("type"),
    value: Schema.Literals(["note", "reply"]),
  }),
]);
export type NoteFilterTerm = typeof NoteFilterTerm.Type;

export const NoteFilterMode = Schema.Literals(["all", "any"]);

export interface NoteQuery {
  terms: readonly NoteFilterTerm[];
  mode: typeof NoteFilterMode.Type;
}

export const tagTerm = (value: string): NoteFilterTerm => ({ kind: "tag", value, negated: false });

export const bookTerm = (value: string): NoteFilterTerm => ({
  kind: "property",
  property: "book",
  value,
  negated: false,
});

/** Filter labels need names for the ids notes carry. */
export interface NoteQueryContext {
  sources: ReadonlyMap<string, string>;
  authors: ReadonlyMap<string, string>;
}

export interface FilteredConversation {
  conversation: Conversation;
  contextIds: ReadonlySet<string>;
}

export interface NoteFilterSuggestion {
  term: NoteFilterTerm;
  label: string;
  group: "Tags" | "Books" | "Authors" | "Type";
  count: number;
}

function matchesPositiveTerm(note: Note, term: NoteFilterTerm): boolean {
  if (term.kind === "tag") return note.tags?.includes(term.value) ?? false;
  switch (term.property) {
    case "book":
      return note.sourceId === term.value;
    case "author":
      return note.author.id === term.value;
    case "type":
      return term.value === (note.parent === null ? "note" : "reply");
  }
}

export function matchesNoteQuery(note: Note, query: NoteQuery): boolean {
  const included = query.terms.filter((term) => !term.negated);
  const excluded = query.terms.filter((term) => term.negated);
  if (excluded.some((term) => matchesPositiveTerm(note, term))) return false;
  if (included.length === 0) return true;
  return query.mode === "all"
    ? included.every((term) => matchesPositiveTerm(note, term))
    : included.some((term) => matchesPositiveTerm(note, term));
}

/** Threads the notes of one book, or of every book when `sourceId` is null. */
export function filterConversation(
  notes: readonly Note[],
  sourceId: string | null,
  query: NoteQuery,
): FilteredConversation {
  const scoped = notes.filter((note) => sourceId === null || note.sourceId === sourceId);
  const full = buildConversation(scoped);
  if (query.terms.length === 0) return { conversation: full, contextIds: new Set() };

  const matchingIds = new Set(
    scoped
      .filter((note) => note.deletedAt === null && matchesNoteQuery(note, query))
      .map((note) => note.id),
  );
  const includedIds = new Set(matchingIds);

  const includeDescendants = (id: string): void => {
    for (const child of full.childrenOf(id)) {
      includedIds.add(child.id);
      includeDescendants(child.id);
    }
  };
  for (const id of matchingIds) {
    includeDescendants(id);
    let current = full.byId.get(id);
    const seen = new Set<string>();
    while (current?.parent && !seen.has(current.id)) {
      seen.add(current.id);
      includedIds.add(current.parent);
      current = full.byId.get(current.parent);
    }
  }

  const visible = scoped.filter((note) => includedIds.has(note.id));
  const contextIds = new Set(
    visible.filter((note) => !matchingIds.has(note.id)).map((note) => note.id),
  );
  return { conversation: buildConversation(visible), contextIds };
}

const PROPERTY_NAMES = { book: "Book", author: "Author", type: "Type" } as const;

function termName(term: NoteFilterTerm, context: NoteQueryContext): string {
  if (term.kind === "tag") return term.value;
  switch (term.property) {
    case "book":
      return context.sources.get(term.value) ?? UNTITLED_BOOK;
    case "author":
      return context.authors.get(term.value) ?? "Unknown author";
    case "type":
      return term.value === "note" ? "Note" : "Reply";
  }
}

export function noteFilterSuggestions(
  notes: readonly Note[],
  context: NoteQueryContext,
): NoteFilterSuggestion[] {
  const tags = new Map<string, number>();
  const books = new Map<string, number>();
  const authors = new Map<string, number>();
  const types = { note: 0, reply: 0 };
  for (const note of notes) {
    if (note.deletedAt !== null) continue;
    for (const tag of note.tags ?? []) {
      if (!isReservedTag(tag)) tags.set(tag, (tags.get(tag) ?? 0) + 1);
    }
    books.set(note.sourceId, (books.get(note.sourceId) ?? 0) + 1);
    authors.set(note.author.id, (authors.get(note.author.id) ?? 0) + 1);
    types[note.parent === null ? "note" : "reply"] += 1;
  }

  const suggest = (
    group: NoteFilterSuggestion["group"],
    term: NoteFilterTerm,
    count: number,
  ): NoteFilterSuggestion => ({ group, term, count, label: termName(term, context) });
  const property = { kind: "property", negated: false } as const;
  return [
    ...Array.from(tags, ([value, count]) => suggest("Tags", tagTerm(value), count)),
    ...Array.from(books, ([value, count]) => suggest("Books", bookTerm(value), count)),
    ...Array.from(authors, ([value, count]) =>
      suggest("Authors", { ...property, property: "author", value }, count),
    ),
    ...(["note", "reply"] as const).map((value) =>
      suggest("Type", { ...property, property: "type", value }, types[value]),
    ),
  ].toSorted((a, b) => a.group.localeCompare(b.group) || a.label.localeCompare(b.label));
}

export function filterTermKey(term: NoteFilterTerm): string {
  return term.kind === "tag" ? `tag:${term.value}` : `${term.property}:${term.value}`;
}

export function filterTermLabel(term: NoteFilterTerm, context: NoteQueryContext): string {
  const name = termName(term, context);
  return term.kind === "tag" ? name : `${PROPERTY_NAMES[term.property]}: ${name}`;
}
