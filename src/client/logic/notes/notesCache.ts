import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { NoteOp } from "../../../shared/types/notes.ts";
import { NoteState } from "../../../shared/notes/noteState.ts";
import { NoteCursor } from "../../../shared/notes/noteSync.ts";
import { idbGet, idbPut, NOTES_STORE } from "../db.ts";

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

/** What this device holds of a club for one account, or null for any other's. */
export const loadNotes = Effect.fn("loadNotes")(
  function* (groupId: string, userId: string) {
    const scoped = yield* idbGet<unknown>(NOTES_STORE, accountKey(groupId, userId));
    // Older versions saved a single copy by group. Only the author can recover
    // it; the next normal save writes their merged copy under the account key.
    const value = scoped ?? (yield* idbGet<unknown>(NOTES_STORE, groupId));
    const stored = yield* Schema.decodeUnknownEffect(StoredNotes)(value);
    return stored.userId === userId ? stored : null;
  },
  Effect.orElseSucceed(() => null),
);

export const saveNotes = (groupId: string, value: StoredNotes): Effect.Effect<void> =>
  idbPut(NOTES_STORE, accountKey(groupId, value.userId), value).pipe(Effect.ignore);
