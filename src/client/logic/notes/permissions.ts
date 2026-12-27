import type { Note } from "../../../shared/types/notes.ts";

export interface NoteViewer {
  userId: string;
  isOwner: boolean;
}

export function canEditNote(note: Note, viewer: NoteViewer): boolean {
  return note.author.id === viewer.userId;
}

export function canDeleteNote(note: Note, viewer: NoteViewer): boolean {
  return note.author.id === viewer.userId || viewer.isOwner;
}
