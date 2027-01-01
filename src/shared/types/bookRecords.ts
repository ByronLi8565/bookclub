import * as Schema from "effect/Schema";

/** What a reader keeps about one book of one club, on each device and in their account. */
export const BookRecord = Schema.Struct({
  groupId: Schema.String,
  sourceId: Schema.String,
  updatedAt: Schema.String,
});
export interface BookRecord extends Schema.Schema.Type<typeof BookRecord> {}

export const bookKey = ({ groupId, sourceId }: Omit<BookRecord, "updatedAt">): string =>
  `${groupId}:${sourceId}`;

/** Between devices the later change wins; a tie is no reason to replace `b`. */
export const isNewer = (
  a: Pick<BookRecord, "updatedAt">,
  b: Pick<BookRecord, "updatedAt"> | null | undefined,
): boolean => !b || Date.parse(a.updatedAt) > Date.parse(b.updatedAt);
