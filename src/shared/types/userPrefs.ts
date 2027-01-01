import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Appearance, DEFAULT_APPEARANCE } from "./theme.ts";

export const SmartArrows = Schema.Literals(["off", "smooth", "instant"]);

export const ReadingPositionOpenPolicy = Schema.Literals(["prefer-local", "prefer-sync"]);

// "auto" shows a two-page (book) spread for PDFs only when it fits nicely
// (wide enough viewport); otherwise it falls back to a single page.
export const PdfPageLayout = Schema.Union([Schema.Literal("single"), Schema.Literal("auto")]);

/** The room left around the words, in either kind of book. */
export const Margins = Schema.Literals(["narrow", "medium", "wide"]);

const ReaderPrefs = Schema.Struct({
  smartArrows: SmartArrows,
  readingPositionOpenPolicy: ReadingPositionOpenPolicy,
  pdfPageLayout: PdfPageLayout,
  showProgress: Schema.Boolean,
  margins: Margins,
  hideReadBooks: Schema.Boolean,
  shareReadBooks: Schema.Boolean,
});

const NotesPrefs = Schema.Struct({
  showAvatars: Schema.Boolean,
  hashtagsAddTags: Schema.Boolean,
  showHashtags: Schema.Boolean,
});

export const UserPrefs = Schema.Struct({
  // An installed app from before these preferences still saves without them.
  reader: ReaderPrefs.mapFields((fields) => ({
    ...fields,
    showProgress: fields.showProgress.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    margins: fields.margins.pipe(Schema.withDecodingDefaultKey(Effect.succeed("medium" as const))),
    hideReadBooks: fields.hideReadBooks.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    // Left absent, so such an app cannot undo a choice not to share.
    shareReadBooks: Schema.optionalKey(fields.shareReadBooks),
  })),
  notes: NotesPrefs,
  appearance: Appearance,
});

export const UserPrefsPatch = Schema.Struct({
  reader: Schema.optionalKey(ReaderPrefs.mapFields(Struct.map(Schema.optionalKey))),
  notes: Schema.optionalKey(NotesPrefs.mapFields(Struct.map(Schema.optionalKey))),
  appearance: Schema.optionalKey(Appearance.mapFields(Struct.map(Schema.optionalKey))),
});

export const UserPrefsResponse = Schema.Struct({ prefs: UserPrefs });
export const SetUserPrefsRequest = Schema.Struct({ prefs: UserPrefs });

export type SmartArrows = typeof SmartArrows.Type;
export type ReadingPositionOpenPolicy = typeof ReadingPositionOpenPolicy.Type;
export type Margins = typeof Margins.Type;
export type PdfPageLayout = typeof PdfPageLayout.Type;
export interface UserPrefs extends Schema.Schema.Type<typeof UserPrefs> {}
export interface UserPrefsPatch extends Schema.Schema.Type<typeof UserPrefsPatch> {}

export const DEFAULT_USER_PREFS: UserPrefs = {
  reader: {
    smartArrows: "instant",
    readingPositionOpenPolicy: "prefer-sync",
    pdfPageLayout: "single",
    showProgress: false,
    margins: "medium",
    hideReadBooks: false,
    shareReadBooks: true,
  },
  notes: { showAvatars: true, hashtagsAddTags: true, showHashtags: true },
  appearance: DEFAULT_APPEARANCE,
};

export function mergeUserPrefs(raw: UserPrefsPatch | null | undefined): UserPrefs {
  return {
    reader: { ...DEFAULT_USER_PREFS.reader, ...raw?.reader },
    notes: { ...DEFAULT_USER_PREFS.notes, ...raw?.notes },
    appearance: { ...DEFAULT_USER_PREFS.appearance, ...raw?.appearance },
  };
}
