import { monotonicFactory } from "ulidx";
import type { Highlight, HideAudience, NoteOp } from "../../../shared/types/notes.ts";

const ulid = monotonicFactory();

const now = (): string => new Date().toISOString();

function newNote(sourceId: string, body: string, tags: string[]) {
  const note = { opId: ulid(), noteId: ulid(), sourceId, body, createdAt: now() };
  return tags.length > 0 ? { ...note, tags } : note;
}

export function addNoteOp(
  sourceId: string,
  body: string,
  highlights: Highlight[],
  tags: string[] = [],
): NoteOp {
  return { ...newNote(sourceId, body, tags), kind: "add", highlights };
}

export function addReplyOp(
  sourceId: string,
  parent: string,
  body: string,
  tags: string[] = [],
): NoteOp {
  return { ...newNote(sourceId, body, tags), kind: "reply", parent };
}

export function editNoteOp(
  noteId: string,
  body: string,
  addTags: string[] = [],
  removeTags: string[] = [],
): NoteOp {
  return { opId: ulid(), kind: "edit", noteId, body, at: now(), addTags, removeTags };
}

export function removeNoteOp(noteId: string): NoteOp {
  return { opId: ulid(), kind: "remove", noteId, at: now() };
}

export function hideNoteOp(noteId: string, audience: HideAudience, hidden: boolean): NoteOp {
  return { opId: ulid(), kind: "hide", noteId, audience, hidden };
}
