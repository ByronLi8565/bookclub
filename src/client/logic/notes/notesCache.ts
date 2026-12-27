import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { NoteOp } from "../../../shared/types/notes.ts";
import { NoteState } from "../../../shared/notes/noteState.ts";
import { NoteCursor } from "../../../shared/notes/noteSync.ts";
import { idbGet, idbPut, NOTES_STORE, PersistError } from "../db.ts";

type SchemaType<S extends Schema.Top> = S["Type"];

export const StoredNotes = Schema.Struct({
  userId: Schema.String,
  snapshot: NoteState,
  // Copies saved before the server sent revisions have none, and resync whole.
  cursor: Schema.optionalKey(Schema.NullOr(NoteCursor)),
  pendingOps: Schema.mutable(Schema.Array(NoteOp)),
  // Copies saved before refused notes were kept have none.
  failedOps: Schema.optionalKey(Schema.mutable(Schema.Array(NoteOp))),
  updatedAt: Schema.String,
});
export interface StoredNotes extends SchemaType<typeof StoredNotes> {}

const accountKey = (groupId: string, userId: string): string =>
  `account:${JSON.stringify([groupId, userId])}`;

interface NoteCacheStorage {
  get: (key: string) => Effect.Effect<unknown, PersistError>;
  put: (key: string, value: StoredNotes) => Effect.Effect<void, PersistError>;
}

export const makeNoteCache = ({ get, put }: NoteCacheStorage) => ({
  load: Effect.fn("NotesCache.load")(function* (groupId: string, userId: string) {
    const scoped = yield* get(accountKey(groupId, userId));
    // Older versions saved a single copy by group. Only the author can recover
    // it; the next normal save writes their merged copy under the account key.
    const value = scoped === undefined ? yield* get(groupId) : scoped;
    if (value === undefined) return null;
    const stored = yield* Schema.decodeUnknownEffect(StoredNotes)(value).pipe(
      Effect.mapError((cause) => new PersistError({ operation: "NotesCache.decode", cause })),
    );
    return stored.userId === userId ? stored : null;
  }),
  save: (groupId: string, value: StoredNotes) => put(accountKey(groupId, value.userId), value),
});

export const { load: loadNotes, save: saveNotes } = makeNoteCache({
  get: (key) => idbGet<unknown>(NOTES_STORE, key),
  put: (key, value) => idbPut(NOTES_STORE, key, value),
});
