import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Appearance, DEFAULT_APPEARANCE } from "./theme.ts";

export const SmartArrows = Schema.Literals(["off", "smooth", "instant"]);

export const ReadingPositionOpenPolicy = Schema.Literals(["prefer-local", "prefer-sync"]);

// "auto" shows a two-page (book) spread for PDFs only when it fits nicely
// (wide enough viewport); otherwise it falls back to a single page.
export const PdfPageLayout = Schema.Union([Schema.Literal("single"), Schema.Literal("auto")]);

const ReaderPrefs = Schema.Struct({
  smartArrows: SmartArrows,
  readingPositionOpenPolicy: ReadingPositionOpenPolicy,
  pdfPageLayout: PdfPageLayout,
  showProgress: Schema.Boolean,
});

const NotesPrefs = Schema.Struct({
  showAvatars: Schema.Boolean,
  hashtagsAddTags: Schema.Boolean,
  showHashtags: Schema.Boolean,
});

export const UserPrefs = Schema.Struct({
  // An installed app from before this preference still saves without it.
  reader: ReaderPrefs.mapFields((fields) => ({
    ...fields,
    showProgress: fields.showProgress.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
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
export type PdfPageLayout = typeof PdfPageLayout.Type;
export interface UserPrefs extends Schema.Schema.Type<typeof UserPrefs> {}
export interface UserPrefsPatch extends Schema.Schema.Type<typeof UserPrefsPatch> {}

export const DEFAULT_USER_PREFS: UserPrefs = {
  reader: {
    smartArrows: "instant",
    readingPositionOpenPolicy: "prefer-sync",
    pdfPageLayout: "single",
    showProgress: false,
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
