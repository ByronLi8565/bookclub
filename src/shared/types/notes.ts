import * as Schema from "effect/Schema";

export const NoteAuthor = Schema.Struct({ id: Schema.String, name: Schema.String });
export interface NoteAuthor extends Schema.Schema.Type<typeof NoteAuthor> {}

// A highlight is a note whose body is just the quoted passage.
export const HIGHLIGHT_TAG = "highlight";

export const PdfRect = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
export interface PdfRect extends Schema.Schema.Type<typeof PdfRect> {}

const EpubHighlightAnchor = Schema.Struct({ kind: Schema.tag("epub-cfi"), value: Schema.String });
const PdfHighlightAnchor = Schema.Struct({
  kind: Schema.tag("pdf-text"),
  page: Schema.Number,
  rects: Schema.mutable(Schema.Array(PdfRect)),
});
export const HighlightAnchor = Schema.Union([EpubHighlightAnchor, PdfHighlightAnchor]).pipe(
  Schema.toTaggedUnion("kind"),
);
export type HighlightAnchor = typeof HighlightAnchor.Type;

export const QuoteSelector = Schema.Struct({
  type: Schema.tag("TextQuoteSelector"),
  exact: Schema.String,
  prefix: Schema.String,
  suffix: Schema.String,
});
export interface QuoteSelector extends Schema.Schema.Type<typeof QuoteSelector> {}

export const Highlight = Schema.Struct({
  id: Schema.String,
  sourceId: Schema.String,
  anchor: HighlightAnchor,
  quote: QuoteSelector,
  createdAt: Schema.String,
});
export interface Highlight extends Schema.Schema.Type<typeof Highlight> {}

export const Note = Schema.Struct({
  id: Schema.String,
  seq: Schema.Number,
  sourceId: Schema.String,
  author: NoteAuthor,
  parent: Schema.NullOr(Schema.String),
  body: Schema.String,
  highlights: Schema.mutable(Schema.Array(Highlight)),
  createdAt: Schema.String,
  editedAt: Schema.NullOr(Schema.String),
  deletedAt: Schema.NullOr(Schema.String),
  version: Schema.Number,
  // Free-form markers on a note. Optional so notes persisted before tags
  // existed (and the DO snapshots holding them) keep deserializing untouched.
  tags: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  // The server keeps every reader who hid the note; a reader is only ever sent
  // their own id, and an author never learns that their note is hidden.
  hiddenBy: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  hiddenForClub: Schema.optionalKey(Schema.Boolean),
});
export interface Note extends Schema.Schema.Type<typeof Note> {}

export const HideAudience = Schema.Literals(["me", "club"]);
export type HideAudience = typeof HideAudience.Type;

export function epubAnchor(value: string): HighlightAnchor {
  return { kind: "epub-cfi", value };
}

export function pdfAnchor(page: number, rects: PdfRect[]): HighlightAnchor {
  return { kind: "pdf-text", page, rects };
}

// `opId` and `noteId` come from the client, so a note can be answered, edited
// and replayed before the server has seen it. `seq` is the server's to assign.
const NoteOpFields = { opId: Schema.String, noteId: Schema.String };
const NewNoteFields = {
  ...NoteOpFields,
  sourceId: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  tags: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
};
export const NoteOp = Schema.Union([
  Schema.Struct({
    ...NewNoteFields,
    kind: Schema.tag("add"),
    highlights: Schema.mutable(Schema.Array(Highlight)),
  }),
  Schema.Struct({ ...NewNoteFields, kind: Schema.tag("reply"), parent: Schema.String }),
  Schema.Struct({
    ...NoteOpFields,
    kind: Schema.tag("edit"),
    body: Schema.String,
    at: Schema.String,
    addTags: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
    removeTags: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  }),
  Schema.Struct({
    ...NoteOpFields,
    kind: Schema.tag("update-tags"),
    add: Schema.mutable(Schema.Array(Schema.String)),
    remove: Schema.mutable(Schema.Array(Schema.String)),
  }),
  Schema.Struct({ ...NoteOpFields, kind: Schema.tag("remove"), at: Schema.String }),
  Schema.Struct({
    ...NoteOpFields,
    kind: Schema.tag("rebind"),
    highlightId: Schema.String,
    anchor: HighlightAnchor,
  }),
  Schema.Struct({
    ...NoteOpFields,
    kind: Schema.tag("hide"),
    audience: HideAudience,
    hidden: Schema.Boolean,
  }),
]).pipe(Schema.toTaggedUnion("kind"));
export type NoteOp = typeof NoteOp.Type;

export const NoteRejectionReason = { Forbidden: "forbidden", Gone: "gone" } as const;

const NoteRejectionReasonSchema = Schema.Literals(Object.values(NoteRejectionReason));

export const RejectedOp = Schema.Struct({ opId: Schema.String, reason: NoteRejectionReasonSchema });
export interface RejectedOp extends Schema.Schema.Type<typeof RejectedOp> {}

export const ApplyOpsResult = Schema.Struct({
  appliedOpIds: Schema.mutable(Schema.Array(Schema.String)),
  rejectedOps: Schema.mutable(Schema.Array(RejectedOp)),
});
export interface ApplyOpsResult extends Schema.Schema.Type<typeof ApplyOpsResult> {}
