import * as Schema from "effect/Schema";
import { BookRecord } from "./bookRecords.ts";

/** A reader's word on whether they have read a book. Unread is kept as a dated
 *  record too, so an older copy elsewhere cannot bring the mark back. */
export const ReadMark = Schema.Struct({ ...BookRecord.fields, read: Schema.Boolean });
export interface ReadMark extends Schema.Schema.Type<typeof ReadMark> {}

/** A member and the club's books they have read, as far as they share them. */
export const BookReader = Schema.Struct({
  id: Schema.String,
  sourceIds: Schema.Array(Schema.String),
});
export interface BookReader extends Schema.Schema.Type<typeof BookReader> {}

export const ReadMarksResponse = Schema.Struct({ marks: Schema.Array(ReadMark) });
export const SetReadMarkRequest = Schema.Struct({ mark: ReadMark });
export const ReadMarkResponse = Schema.Struct({ mark: ReadMark });
