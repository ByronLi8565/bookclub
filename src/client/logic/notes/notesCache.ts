import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { NoteOp } from "../../../shared/types/notes.ts";
import { NoteState } from "../../../shared/notes/noteState.ts";
import { NoteCursor } from "../../../shared/notes/noteSync.ts";
import { idbGet, idbUpdate, NOTES_STORE } from "../db.ts";

type SchemaType<S extends Schema.Top> = S["Type"];

const UnsentOps = Schema.Struct({
  pendingOps: Schema.mutable(Schema.Array(NoteOp)),
  // Copies saved before refused notes were kept have none.
  failedOps: Schema.optionalKey(Schema.mutable(Schema.Array(NoteOp))),
});

export const StoredNotes = Schema.Struct({
  ...UnsentOps.fields,
  userId: Schema.String,
  snapshot: NoteState,
  // Copies saved before the server sent revisions have none, and resync whole.
  cursor: Schema.optionalKey(Schema.NullOr(NoteCursor)),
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

const decodeUnsent = Schema.decodeUnknownOption(UnsentOps);

/** Keeps the unsent ops already saved that are not `ownOpIds`: another tab of
 *  the same club wrote them, and they may exist nowhere else. */
export const saveNotes = (
  groupId: string,
  value: StoredNotes,
  ownOpIds: ReadonlySet<string>,
): Effect.Effect<void> =>
  idbUpdate(NOTES_STORE, accountKey(groupId, value.userId), (saved) => {
    const others = (ops: readonly NoteOp[] = []) => ops.filter(({ opId }) => !ownOpIds.has(opId));
    const { pendingOps, failedOps } = Option.getOrElse(decodeUnsent(saved), () => ({
      pendingOps: [],
      failedOps: [],
    }));
    return {
      ...value,
      pendingOps: [...others(pendingOps), ...value.pendingOps],
      failedOps: [...others(failedOps), ...(value.failedOps ?? [])],
    };
  }).pipe(Effect.ignore);
