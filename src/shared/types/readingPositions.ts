import * as Schema from "effect/Schema";
import { bookKey, BookRecord } from "./bookRecords.ts";

const EpubReadingPosition = Schema.Struct({
  kind: Schema.tag("epub"),
  cfi: Schema.String,
  percentage: Schema.Number,
});

const PdfReadingPosition = Schema.Struct({
  kind: Schema.tag("pdf"),
  page: Schema.Number,
  scrollRatio: Schema.Number,
  zoom: Schema.Number,
  percentage: Schema.Number,
});

export const SourceReadingPosition = Schema.Union([EpubReadingPosition, PdfReadingPosition]).pipe(
  Schema.toTaggedUnion("kind"),
);

export const StoredReadingPosition = Schema.Union([
  Schema.Struct({ ...BookRecord.fields, ...EpubReadingPosition.fields }),
  Schema.Struct({ ...BookRecord.fields, ...PdfReadingPosition.fields }),
]).pipe(Schema.toTaggedUnion("kind"));

// The envelope repeats the position's own key, so the two must name one book.
export const SetReadingPositionRequest = Schema.Struct({
  groupId: Schema.String,
  sourceId: Schema.String,
  position: StoredReadingPosition,
}).check(
  Schema.makeFilter(({ position, ...book }) => bookKey(position) === bookKey(book), {
    message: "the position belongs to the requested book",
  }),
);

export const ReadingPositionResponse = Schema.Struct({
  position: Schema.NullOr(StoredReadingPosition),
});

export const ReadingPositionsResponse = Schema.Struct({
  positions: Schema.Array(StoredReadingPosition),
});

export type SourceReadingPosition = typeof SourceReadingPosition.Type;
export type StoredReadingPosition = typeof StoredReadingPosition.Type;
