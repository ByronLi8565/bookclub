import { Effect, Schema } from "effect";
import { Command } from "foldkit";
import { m } from "foldkit/message";
import { ReadMark } from "../../shared/types/readBooks.ts";
import { localReadMarks, setReadMark, syncReadMarks } from "../logic/settings/readBooks.ts";

export const MarkedBook = m("MarkedBook", { sourceId: Schema.String, read: Schema.Boolean });
export const LoadedReadMarks = m("LoadedReadMarks", {
  userId: Schema.String,
  marks: Schema.Array(ReadMark),
});

export const SyncReadMarks = Command.define("SyncReadMarks", {
  args: { userId: Schema.String },
  messages: [LoadedReadMarks],
  execute: ({ userId }) =>
    syncReadMarks(userId).pipe(Effect.map((marks) => LoadedReadMarks({ userId, marks }))),
});

/** Shown from this device at once; the account hears about it in the background. */
export const SaveReadMark = Command.define("SaveReadMark", {
  args: {
    userId: Schema.String,
    groupId: Schema.String,
    sourceId: Schema.String,
    read: Schema.Boolean,
  },
  messages: [LoadedReadMarks],
  execute: ({ read, ...ref }) =>
    Effect.gen(function* () {
      setReadMark(ref, read);
      yield* Effect.forkDetach(syncReadMarks(ref.userId));
      return LoadedReadMarks({ userId: ref.userId, marks: localReadMarks(ref.userId) });
    }),
});
