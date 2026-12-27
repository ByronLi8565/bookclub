import { Effect, Schema, Stream } from "effect";
import { Command } from "foldkit";
import * as FoldkitFile from "foldkit/file";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import {
  BOOKCLUB_ARCHIVE_CONTENT_TYPE,
  BOOKCLUB_ARCHIVE_EXTENSION,
} from "../../shared/backups/bookclubArchive.ts";
import { formatBytes } from "../../shared/format.ts";
import { groupUrlName } from "../../shared/groupUrls.ts";
import { IMAGE_CONTENT_TYPES, UPLOAD_FILE_FIELD } from "../../shared/http/uploads.ts";
import {
  avatarImagePath,
  ClubProfile,
  MAX_DISPLAY_NAME_LENGTH,
} from "../../shared/types/profiles.ts";
import { decode } from "../../shared/schema.ts";
import {
  DEFAULT_USER_PREFS,
  PdfPageLayout,
  ReadingPositionOpenPolicy,
  SmartArrows,
  UserPrefs,
  UserPrefsPatch,
  mergeUserPrefs,
} from "../../shared/types/userPrefs.ts";
import {
  Appearance,
  THEME_LABELS,
  THEME_PRESETS,
  THEME_TOKEN_KEYS,
  ThemeId,
  parseThemeConfig,
  resolveThemeTokens,
  serializeThemeConfig,
} from "../../shared/types/theme.ts";
import { previewGroupBackup, saveGroupBackup } from "../logic/groups/backupAccess.ts";
import { applyTheme } from "../logic/theme.ts";
import { isNative } from "../logic/net/api.ts";
import { readLocal, readVersionedLocal, removeLocal, writeLocal } from "../logic/storage.ts";
import { bookclubClient } from "../logic/net/bookclubClient.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalTabsView, modalView } from "./modal.ts";
import { cachedSessionUser } from "./offlineCache.ts";
import { radioMenuView, type RadioMenuOption } from "./radioMenu.ts";
import { sessionImageView } from "./sessionImage.ts";
import type { UserCommand } from "./userCommands.ts";

/** A Foldkit view has no refs, so a Command opens each hidden file input by id.
 *  No stylesheet selects on either id. */
export const AVATAR_INPUT_ID = "settings-avatar-input";
export const BACKUP_INPUT_ID = "settings-backup-input";

/**
 * A backup File is far too big to sit in the Model and has to survive the
 * confirmation step that stands between choosing it and using it, so the two
 * flows park their one in-flight file here — the same way the note editor holds
 * an image while its upload settles. Only one download and one restore can be
 * armed at a time, which is what makes the two fixed keys enough. Each file
 * names its club, because it outlives the modal it was armed in.
 */
const armedBackupFiles = new Map<
  "download" | "restore",
  { readonly groupId: string; readonly file: File }
>();

const armedBackupFile = (kind: "download" | "restore", groupId: string): File | undefined => {
  const armed = armedBackupFiles.get(kind);
  return armed?.groupId === groupId ? armed.file : undefined;
};

export const SettingsCategory = Schema.Literals(["account", "user", "general", "reader"]);
export type SettingsCategory = typeof SettingsCategory.Type;

export const SettingsNotice = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  tone: Schema.Literals(["info", "error"]),
});

const ArmedBackupDownload = Schema.Struct({
  groupId: Schema.String,
  name: Schema.String,
  size: Schema.Number,
});

const BackupRestorePreview = Schema.Struct({
  groupId: Schema.String,
  clubName: Schema.String,
  notes: Schema.Number,
  images: Schema.Number,
  createdAt: Schema.String,
});

export const SettingsModel = Schema.Struct({
  /** Null until the reader picks a page, because which pages exist depends on
   *  whether a book is open — knowledge the view has and the Model does not. */
  category: Schema.NullOr(SettingsCategory),
  prefs: UserPrefs,
  /** Counts the reader's own preference changes. A server copy requested
   *  before the latest change is older than what is on screen, so its answer
   *  is dropped rather than allowed to undo the toggle. */
  prefsRevision: Schema.Number,
  /** The custom-theme textarea's own text, edited independently of `prefs`
   *  until it's submitted — typing shouldn't save on every keystroke, and an
   *  in-progress line with a typo shouldn't be overwritten by a resync. */
  customThemeDraft: Schema.String,
  customThemeErrors: Schema.Array(Schema.String),
  /** Which settings dropdown is showing its menu, by the id the view gives it. */
  openDropdown: Schema.NullOr(Schema.String),
  /** Null while the nickname field is untouched, so it follows the club profile
   *  the host passes in. */
  displayName: Schema.NullOr(Schema.String),
  savingName: Schema.Boolean,
  uploadingAvatar: Schema.Boolean,
  backupBusy: Schema.NullOr(Schema.Literals(["download", "restore"])),
  armedDownload: Schema.NullOr(ArmedBackupDownload),
  restorePreview: Schema.NullOr(BackupRestorePreview),
  /** Toasts are page chrome the host owns, so the sentence is published here
   *  and the host takes it off as it raises the toast. */
  notice: Schema.NullOr(SettingsNotice),
});
export type SettingsModel = typeof SettingsModel.Type;

const PREFS_KEY = "bookclub.userPrefs:v1";
const LEGACY_PREFS_KEY = "bookclub.userPrefs";

/** Preferences are local-first, so they apply on the first paint instead of
 *  flipping when `/me/prefs` answers, and still apply with no connection. The
 *  server copy is what makes them follow the reader between devices. */
export const cachedUserPrefs = (): UserPrefs =>
  mergeUserPrefs(
    decode(UserPrefsPatch, readVersionedLocal(PREFS_KEY, LEGACY_PREFS_KEY)) ?? DEFAULT_USER_PREFS,
  );

/** A change the server has not taken yet, per reader because the next one to sign
 *  in on this device must not have it saved to their account. */
const unsentPrefsKey = (userId: string): string => `bookclub.userPrefs.unsent.${userId}`;

const unsentUserPrefs = (): UserPrefs | null => {
  const user = cachedSessionUser();
  if (user === null) return null;
  const unsent = decode(UserPrefsPatch, readLocal(unsentPrefsKey(user.id)));
  return unsent === null ? null : mergeUserPrefs(unsent);
};

export const initialSettingsModel = (prefs = cachedUserPrefs()): SettingsModel => ({
  category: null,
  prefs,
  prefsRevision: 0,
  customThemeDraft: serializeThemeConfig(resolveThemeTokens(prefs.appearance)),
  customThemeErrors: [],
  openDropdown: null,
  displayName: null,
  savingName: false,
  uploadingAvatar: false,
  backupBusy: null,
  armedDownload: null,
  restorePreview: null,
  notice: null,
});

export const OpenedSettings = m("OpenedSettings");
export const ChoseSettingsCategory = m("ChoseSettingsCategory", { category: SettingsCategory });
export const ToggledSettingsDropdown = m("ToggledSettingsDropdown", { dropdown: Schema.String });
export const LoadedUserPrefs = m("LoadedUserPrefs", { prefs: UserPrefs, revision: Schema.Number });
export const FoundUnsentUserPrefs = m("FoundUnsentUserPrefs", {
  prefs: UserPrefs,
  revision: Schema.Number,
});
export const ChoseOpeningPosition = m("ChoseOpeningPosition", { value: ReadingPositionOpenPolicy });
export const ChosePdfPageLayout = m("ChosePdfPageLayout", { value: PdfPageLayout });
export const ChoseSmartArrows = m("ChoseSmartArrows", { value: SmartArrows });
export const ToggledShowAvatars = m("ToggledShowAvatars", { value: Schema.Boolean });
export const ToggledHashtagsAddTags = m("ToggledHashtagsAddTags", { value: Schema.Boolean });
export const ToggledShowHashtags = m("ToggledShowHashtags", { value: Schema.Boolean });
export const ChoseTheme = m("ChoseTheme", { themeId: ThemeId });
export const ChangedCustomThemeConfig = m("ChangedCustomThemeConfig", { value: Schema.String });
export const SubmittedCustomThemeConfig = m("SubmittedCustomThemeConfig");
export const ChangedDisplayName = m("ChangedDisplayName", { value: Schema.String });
export const SubmittedDisplayName = m("SubmittedDisplayName", {
  groupId: Schema.String,
  displayName: Schema.String,
});
export const SavedClubProfile = m("SavedClubProfile", { profile: ClubProfile });
export const ChoseAvatarPhoto = m("ChoseAvatarPhoto");
export const SelectedAvatarImage = m("SelectedAvatarImage", { file: FoldkitFile.File });
export const UploadedAvatar = m("UploadedAvatar", { imageId: Schema.String });
export const RequestedBackupDownload = m("RequestedBackupDownload", {
  groupId: Schema.String,
  groupRef: Schema.String,
});
export const ArmedBackupDownloadMessage = m(
  "ArmedBackupDownloadMessage",
  ArmedBackupDownload.fields,
);
export const CancelledBackupDownload = m("CancelledBackupDownload");
export const ConfirmedBackupDownload = m("ConfirmedBackupDownload", { groupId: Schema.String });
export const SavedBackupDownload = m("SavedBackupDownload", { name: Schema.String });
export const ChoseRestoreFile = m("ChoseRestoreFile");
export const SelectedBackupFile = m("SelectedBackupFile", {
  groupId: Schema.String,
  file: FoldkitFile.File,
});
export const PreviewedBackup = m("PreviewedBackup", BackupRestorePreview.fields);
export const CancelledBackupRestore = m("CancelledBackupRestore");
export const ConfirmedBackupRestore = m("ConfirmedBackupRestore", {
  groupId: Schema.String,
  groupRef: Schema.String,
});
export const RestoredBackup = m("RestoredBackup", { notes: Schema.Number, images: Schema.Number });
export const CompletedSettingsAction = m("CompletedSettingsAction");
export const FailedSettingsAction = m("FailedSettingsAction", {
  title: Schema.String,
  body: Schema.String,
});

export const SettingsMessage = Schema.Union([
  OpenedSettings,
  ChoseSettingsCategory,
  ToggledSettingsDropdown,
  LoadedUserPrefs,
  FoundUnsentUserPrefs,
  ChoseOpeningPosition,
  ChosePdfPageLayout,
  ChoseSmartArrows,
  ToggledShowAvatars,
  ToggledHashtagsAddTags,
  ToggledShowHashtags,
  ChoseTheme,
  ChangedCustomThemeConfig,
  SubmittedCustomThemeConfig,
  ChangedDisplayName,
  SubmittedDisplayName,
  SavedClubProfile,
  ChoseAvatarPhoto,
  SelectedAvatarImage,
  UploadedAvatar,
  RequestedBackupDownload,
  ArmedBackupDownloadMessage,
  CancelledBackupDownload,
  ConfirmedBackupDownload,
  SavedBackupDownload,
  ChoseRestoreFile,
  SelectedBackupFile,
  PreviewedBackup,
  CancelledBackupRestore,
  ConfirmedBackupRestore,
  RestoredBackup,
  CompletedSettingsAction,
  FailedSettingsAction,
]);
export type SettingsMessage = typeof SettingsMessage.Type;

export const settingsUserCommands = (
  model: SettingsModel,
): readonly UserCommand<SettingsMessage>[] => [
  ...ThemeId.literals
    .filter((themeId) => themeId !== model.prefs.appearance.themeId)
    .map((themeId) => ({
      id: `theme.${themeId}`,
      title: `Use ${THEME_LABELS[themeId]} theme`,
      category: "Appearance",
      message: ChoseTheme({ themeId }),
    })),
  {
    id: "settings.avatars",
    title: model.prefs.notes.showAvatars ? "Hide profile pictures" : "Show profile pictures",
    category: "Settings",
    message: ToggledShowAvatars({ value: !model.prefs.notes.showAvatars }),
  },
  {
    id: "settings.hashtags",
    title: model.prefs.notes.showHashtags ? "Hide hashtags" : "Show hashtags",
    category: "Settings",
    message: ToggledShowHashtags({ value: !model.prefs.notes.showHashtags }),
  },
  {
    id: "settings.hashtag-tags",
    title: model.prefs.notes.hashtagsAddTags
      ? "Stop adding tags from hashtags"
      : "Add tags from hashtags",
    category: "Settings",
    message: ToggledHashtagsAddTags({ value: !model.prefs.notes.hashtagsAddTags }),
  },
  {
    id: "settings.opening-position",
    title:
      model.prefs.reader.readingPositionOpenPolicy === "prefer-local"
        ? "Sync position when opening a book"
        : "Use local position when opening a book",
    category: "Settings",
    message: ChoseOpeningPosition({
      value:
        model.prefs.reader.readingPositionOpenPolicy === "prefer-local"
          ? "prefer-sync"
          : "prefer-local",
    }),
  },
  ...(["off", "smooth", "instant"] as const)
    .filter((value) => value !== model.prefs.reader.smartArrows)
    .map((value) => ({
      id: `settings.smart-arrows.${value}`,
      title: `Smart arrow keys: ${value}`,
      category: "Settings",
      message: ChoseSmartArrows({ value }),
    })),
];

export const isSettingsMessage = tagGuard(SettingsMessage);

export const LoadUserPrefs = Command.define("LoadUserPrefs", {
  args: { revision: Schema.Number },
  messages: [LoadedUserPrefs, FoundUnsentUserPrefs, CompletedSettingsAction],
  execute: ({ revision }) =>
    Effect.gen(function* () {
      const unsent = unsentUserPrefs();
      if (unsent !== null) return FoundUnsentUserPrefs({ prefs: unsent, revision });
      const client = yield* bookclubClient;
      const { prefs } = yield* client.accounts.prefs({});
      return LoadedUserPrefs({ prefs, revision });
    }).pipe(
      // The local copy already applies, so a failed round trip stays silent.
      Effect.catch(() => Effect.succeed(CompletedSettingsAction())),
    ),
});

/** Only an answer the reader has not since overruled is written down, so the
 *  next cold start paints what they last chose. */
export const RememberUserPrefs = Command.define("RememberUserPrefs", {
  args: { prefs: UserPrefs },
  messages: [CompletedSettingsAction],
  execute: ({ prefs }) =>
    Effect.sync(() => {
      writeLocal(PREFS_KEY, prefs);
      return CompletedSettingsAction();
    }),
});

/** Paints the theme immediately, ahead of whatever `SaveUserPrefs` round trip
 *  is also in flight — a reader picking a preset should see it right away. */
export const ApplyTheme = Command.define("ApplyTheme", {
  args: { appearance: Appearance },
  messages: [CompletedSettingsAction],
  execute: ({ appearance }) =>
    Effect.sync(() => {
      applyTheme(appearance);
      return CompletedSettingsAction();
    }),
});

/** A run of toggles is one intent, so an older sync is interrupted rather than
 *  raced, the way `startSync` interrupts its fiber. */
export const SaveUserPrefs = Command.define("SaveUserPrefs", {
  args: { prefs: UserPrefs },
  messages: [CompletedSettingsAction],
  interrupt: true,
  execute: ({ prefs }) =>
    Effect.suspend(() => {
      const user = cachedSessionUser();
      // The local copy is written first and unconditionally: a toggle has to hold
      // even when the round trip that shares it does not.
      writeLocal(PREFS_KEY, prefs);
      if (user !== null) writeLocal(unsentPrefsKey(user.id), prefs);
      return bookclubClient.pipe(
        Effect.flatMap((client) => client.accounts.setPrefs({ payload: { prefs } })),
        Effect.map(() => {
          if (user !== null) removeLocal(unsentPrefsKey(user.id));
          return CompletedSettingsAction();
        }),
        Effect.catch(() => Effect.succeed(CompletedSettingsAction())),
      );
    }),
});

/**
 * The path segment is spelled `groupRef`, but the handler addresses the club's
 * agent by it, so what it wants is the `groupId` — this is the one club call
 * that is not a slug-publicId reference.
 */
export const SaveClubProfile = Command.define("SaveClubProfile", {
  args: { groupId: Schema.String, displayName: Schema.String },
  messages: [SavedClubProfile, FailedSettingsAction],
  execute: ({ groupId, displayName }) =>
    bookclubClient.pipe(
      Effect.flatMap((client) =>
        client.accounts.setClubProfile({ params: { groupRef: groupId }, payload: { displayName } }),
      ),
      Effect.map(({ profile }) => SavedClubProfile({ profile })),
      Effect.catch(() =>
        Effect.succeed(
          FailedSettingsAction({
            title: "Name update failed",
            body: "Couldn't update your name for this club.",
          }),
        ),
      ),
    ),
});

export const UploadAvatarImage = Command.define("UploadAvatarImage", {
  args: { file: FoldkitFile.File },
  messages: [UploadedAvatar, FailedSettingsAction],
  execute: ({ file }) => {
    const payload = new FormData();
    payload.append(UPLOAD_FILE_FIELD, file);
    return bookclubClient.pipe(
      Effect.flatMap((client) => client.accounts.uploadAvatar({ payload })),
      Effect.map(({ id }) => UploadedAvatar({ imageId: id })),
      Effect.catch(() =>
        Effect.succeed(
          FailedSettingsAction({
            title: "Photo upload failed",
            body: "Try a smaller image or a different file.",
          }),
        ),
      ),
    );
  },
});

export const OpenSettingsFilePicker = Command.define("OpenSettingsFilePicker", {
  args: { inputId: Schema.String },
  messages: [CompletedSettingsAction],
  execute: ({ inputId }) =>
    Effect.sync(() => {
      const input = globalThis.document.getElementById(inputId);
      if (input instanceof HTMLInputElement) input.click();
      return CompletedSettingsAction();
    }),
});

/** The archive is built server-side and only then offered, so the reader is told
 *  how big the download is before it starts. */
export const PrepareGroupBackup = Command.define("PrepareGroupBackup", {
  args: { groupId: Schema.String, groupRef: Schema.String },
  messages: [ArmedBackupDownloadMessage, FailedSettingsAction],
  execute: ({ groupId, groupRef }) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.groups.exportBackup({ params: { groupRef } })),
      Effect.flatMap((stream) => Stream.runCollect(stream)),
      Effect.map((chunks) => {
        // SAFETY: the response stream yields Uint8Array chunks backed by ArrayBuffer, not SharedArrayBuffer.
        const parts = [...chunks] as BlobPart[];
        const file = new File(parts, `notes${BOOKCLUB_ARCHIVE_EXTENSION}`, {
          type: BOOKCLUB_ARCHIVE_CONTENT_TYPE,
        });
        armedBackupFiles.set("download", { groupId, file });
        return ArmedBackupDownloadMessage({ groupId, name: file.name, size: file.size });
      }),
      Effect.catch(() =>
        Effect.succeed(
          FailedSettingsAction({
            title: "Backup failed",
            body: "Couldn't create the notes backup.",
          }),
        ),
      ),
    ),
});

export const SaveGroupBackupFile = Command.define("SaveGroupBackupFile", {
  args: { groupId: Schema.String },
  messages: [SavedBackupDownload, FailedSettingsAction],
  execute: ({ groupId }) =>
    Effect.suspend(() => {
      const file = armedBackupFile("download", groupId);
      if (file === undefined) {
        return Effect.succeed(
          FailedSettingsAction({ title: "Backup failed", body: "Couldn't save the notes backup." }),
        );
      }
      return Effect.tryPromise(() => saveGroupBackup(file)).pipe(
        Effect.map(() => {
          armedBackupFiles.delete("download");
          return SavedBackupDownload({ name: file.name });
        }),
        Effect.orElseSucceed(() =>
          FailedSettingsAction({ title: "Backup failed", body: "Couldn't save the notes backup." }),
        ),
      );
    }),
});

/** A chosen archive is decoded and checked against the club it would land in
 *  before anything is offered to replace. */
export const PreviewBackupArchive = Command.define("PreviewBackupArchive", {
  args: { groupId: Schema.String, file: FoldkitFile.File },
  messages: [PreviewedBackup, FailedSettingsAction],
  execute: ({ groupId, file }) =>
    Effect.promise(() => previewGroupBackup(file)).pipe(
      Effect.map((result) => {
        if (!result.ok) {
          return FailedSettingsAction({
            title: "Invalid backup",
            body: "This file isn't a supported Bookclub backup.",
          });
        }
        const { manifest } = result.value;
        if (manifest.club.id !== groupId) {
          return FailedSettingsAction({
            title: "Different club",
            body: "This backup belongs to a different club.",
          });
        }
        armedBackupFiles.set("restore", { groupId, file });
        return PreviewedBackup({
          groupId,
          clubName: manifest.club.name,
          notes: manifest.notes.length,
          images: manifest.images.length,
          createdAt: manifest.createdAt,
        });
      }),
    ),
});

export const RestoreGroupBackup = Command.define("RestoreGroupBackup", {
  args: { groupId: Schema.String, groupRef: Schema.String },
  messages: [RestoredBackup, FailedSettingsAction],
  execute: ({ groupId, groupRef }) =>
    Effect.suspend(() => {
      const file = armedBackupFile("restore", groupId);
      if (file === undefined) {
        return Effect.succeed(
          FailedSettingsAction({ title: "Restore failed", body: "No notes were replaced." }),
        );
      }
      const payload = new FormData();
      payload.append(UPLOAD_FILE_FIELD, file);
      return bookclubClient.pipe(
        Effect.flatMap((client) => client.groups.restoreBackup({ params: { groupRef }, payload })),
        Effect.map(({ notes, images }) => {
          armedBackupFiles.delete("restore");
          return RestoredBackup({ notes, images });
        }),
        Effect.catch(() =>
          Effect.succeed(
            FailedSettingsAction({ title: "Restore failed", body: "No notes were replaced." }),
          ),
        ),
      );
    }),
});

export type SettingsCommand =
  | ReturnType<typeof LoadUserPrefs>
  | ReturnType<typeof RememberUserPrefs>
  | ReturnType<typeof SaveUserPrefs>
  | ReturnType<typeof ApplyTheme>
  | ReturnType<typeof SaveClubProfile>
  | ReturnType<typeof UploadAvatarImage>
  | ReturnType<typeof OpenSettingsFilePicker>
  | ReturnType<typeof PrepareGroupBackup>
  | ReturnType<typeof SaveGroupBackupFile>
  | ReturnType<typeof PreviewBackupArchive>
  | ReturnType<typeof RestoreGroupBackup>;

type Fold = readonly [SettingsModel, readonly SettingsCommand[]];

const changedPrefs = (model: SettingsModel, prefs: UserPrefs): SettingsModel => ({
  ...model,
  prefs,
  prefsRevision: model.prefsRevision + 1,
});

const withShownPrefs = (model: SettingsModel, prefs: UserPrefs): SettingsModel => ({
  ...model,
  prefs,
  customThemeDraft: serializeThemeConfig(resolveThemeTokens(prefs.appearance)),
  customThemeErrors: [],
});

const savedReaderPref = (model: SettingsModel, reader: UserPrefs["reader"]): Fold => {
  const prefs = { ...model.prefs, reader };
  return [{ ...changedPrefs(model, prefs), openDropdown: null }, [SaveUserPrefs({ prefs })]];
};

const savedNotesPref = (model: SettingsModel, notes: UserPrefs["notes"]): Fold => {
  const prefs = { ...model.prefs, notes };
  return [changedPrefs(model, prefs), [SaveUserPrefs({ prefs })]];
};

const savedAppearance = (model: SettingsModel, appearance: UserPrefs["appearance"]): Fold => {
  const prefs = { ...model.prefs, appearance };
  return [
    withShownPrefs(changedPrefs(model, prefs), prefs),
    [ApplyTheme({ appearance }), SaveUserPrefs({ prefs })],
  ];
};

const counted = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

const notified = (
  model: SettingsModel,
  notice: { readonly title: string; readonly body: string; readonly tone?: "info" | "error" },
): SettingsModel => ({
  ...model,
  notice: { title: notice.title, body: notice.body, tone: notice.tone ?? "info" },
  savingName: false,
  uploadingAvatar: false,
  backupBusy: null,
});

export const updateSettings = (model: SettingsModel, message: SettingsMessage): Fold => {
  switch (message._tag) {
    case "OpenedSettings":
      return [
        { ...initialSettingsModel(model.prefs), prefsRevision: model.prefsRevision },
        [LoadUserPrefs({ revision: model.prefsRevision })],
      ];
    case "ChoseSettingsCategory":
      return [{ ...model, category: message.category, openDropdown: null }, []];
    case "ToggledSettingsDropdown":
      return [
        {
          ...model,
          openDropdown: model.openDropdown === message.dropdown ? null : message.dropdown,
        },
        [],
      ];
    case "LoadedUserPrefs":
      return message.revision === model.prefsRevision
        ? [
            withShownPrefs(model, message.prefs),
            // The server's copy may differ from what booted from cache (a theme
            // picked on another device), so the paint has to catch up too.
            [
              ApplyTheme({ appearance: message.prefs.appearance }),
              RememberUserPrefs({ prefs: message.prefs }),
            ],
          ]
        : [model, []];
    case "FoundUnsentUserPrefs":
      return message.revision === model.prefsRevision
        ? [
            withShownPrefs(model, message.prefs),
            [
              ApplyTheme({ appearance: message.prefs.appearance }),
              SaveUserPrefs({ prefs: message.prefs }),
            ],
          ]
        : [model, []];
    case "ChoseOpeningPosition":
      return savedReaderPref(model, {
        ...model.prefs.reader,
        readingPositionOpenPolicy: message.value,
      });
    case "ChosePdfPageLayout":
      return savedReaderPref(model, { ...model.prefs.reader, pdfPageLayout: message.value });
    case "ChoseSmartArrows":
      return savedReaderPref(model, { ...model.prefs.reader, smartArrows: message.value });
    case "ToggledShowAvatars":
      return savedNotesPref(model, { ...model.prefs.notes, showAvatars: message.value });
    case "ToggledHashtagsAddTags":
      return savedNotesPref(model, { ...model.prefs.notes, hashtagsAddTags: message.value });
    case "ToggledShowHashtags":
      return savedNotesPref(model, { ...model.prefs.notes, showHashtags: message.value });
    case "ChoseTheme": {
      const { appearance } = model.prefs;
      if (message.themeId !== "custom") {
        return savedAppearance(model, { ...appearance, themeId: message.themeId });
      }
      // A first customization starts from whatever's already active, not a blank slate.
      const customColors = appearance.customColors ?? resolveThemeTokens(appearance);
      return savedAppearance(model, { themeId: "custom", customColors });
    }
    case "ChangedCustomThemeConfig":
      return [{ ...model, customThemeDraft: message.value }, []];
    case "SubmittedCustomThemeConfig": {
      const { tokens, errors } = parseThemeConfig(
        model.customThemeDraft,
        resolveThemeTokens(model.prefs.appearance),
      );
      const appearance = { themeId: "custom" as const, customColors: tokens };
      const prefs = { ...model.prefs, appearance };
      return [
        { ...changedPrefs(model, prefs), customThemeErrors: errors },
        [ApplyTheme({ appearance }), SaveUserPrefs({ prefs })],
      ];
    }
    case "ChangedDisplayName":
      return [{ ...model, displayName: message.value }, []];
    case "SubmittedDisplayName": {
      const displayName = message.displayName.trim();
      if (displayName === "") return [model, []];
      return [
        { ...model, savingName: true },
        [SaveClubProfile({ groupId: message.groupId, displayName })],
      ];
    }
    case "SavedClubProfile":
      return [
        {
          ...notified(model, {
            title: "Name updated",
            body: `You'll appear as ${message.profile.displayName} in this club.`,
          }),
          // The field goes back to following the profile the host now holds.
          displayName: null,
        },
        [],
      ];
    case "ChoseAvatarPhoto":
      return [model, [OpenSettingsFilePicker({ inputId: AVATAR_INPUT_ID })]];
    case "SelectedAvatarImage":
      return [{ ...model, uploadingAvatar: true }, [UploadAvatarImage({ file: message.file })]];
    case "UploadedAvatar":
      return [
        notified(model, {
          title: "Photo updated",
          body: "Your profile picture is now visible in your clubs.",
        }),
        [],
      ];
    case "RequestedBackupDownload":
      return [
        { ...model, backupBusy: "download" },
        [PrepareGroupBackup({ groupId: message.groupId, groupRef: message.groupRef })],
      ];
    case "ArmedBackupDownloadMessage":
      return [
        {
          ...model,
          backupBusy: null,
          armedDownload: { groupId: message.groupId, name: message.name, size: message.size },
        },
        [],
      ];
    case "CancelledBackupDownload":
      return [{ ...model, armedDownload: null }, []];
    case "ConfirmedBackupDownload":
      return [
        { ...model, backupBusy: "download" },
        [SaveGroupBackupFile({ groupId: message.groupId })],
      ];
    case "SavedBackupDownload":
      return [
        {
          ...notified(model, {
            title: "Backup created",
            body: isNative
              ? `${message.name} was saved to Documents.`
              : `${message.name} downloaded.`,
          }),
          armedDownload: null,
        },
        [],
      ];
    case "ChoseRestoreFile":
      return [model, [OpenSettingsFilePicker({ inputId: BACKUP_INPUT_ID })]];
    case "SelectedBackupFile":
      return [model, [PreviewBackupArchive({ groupId: message.groupId, file: message.file })]];
    case "PreviewedBackup":
      return [
        {
          ...model,
          restorePreview: {
            groupId: message.groupId,
            clubName: message.clubName,
            notes: message.notes,
            images: message.images,
            createdAt: message.createdAt,
          },
        },
        [],
      ];
    case "CancelledBackupRestore":
      return [{ ...model, restorePreview: null }, []];
    case "ConfirmedBackupRestore":
      return [
        { ...model, backupBusy: "restore" },
        [RestoreGroupBackup({ groupId: message.groupId, groupRef: message.groupRef })],
      ];
    case "RestoredBackup":
      return [
        {
          ...notified(model, {
            title: "Notes restored",
            body: `Restored ${counted(message.notes, "note")} and ${counted(message.images, "image")}.`,
          }),
          restorePreview: null,
        },
        [],
      ];
    case "FailedSettingsAction":
      return [notified(model, { title: message.title, body: message.body, tone: "error" }), []];
    case "CompletedSettingsAction":
      return [model, []];
  }
};

/** What a chosen backup would bring back, as the confirmation reads it. */
export const restorePreviewSummary = (preview: typeof BackupRestorePreview.Type): string =>
  `${preview.clubName} · ${counted(preview.notes, "note")} · ${counted(preview.images, "image")} · ${new Date(
    preview.createdAt,
  ).toLocaleString()}`;

/** A nickname is saved only when it says something new: an emptied field or
 *  the name the club already has is not a change. */
export const canSaveDisplayName = (model: SettingsModel, profile: ClubProfile): boolean => {
  const displayName = (model.displayName ?? profile.displayName).trim();
  return (
    !model.savingName &&
    !model.uploadingAvatar &&
    displayName !== "" &&
    displayName !== profile.displayName
  );
};

export interface SettingsGroupRef {
  readonly groupId: string;
  readonly slug: string;
  readonly publicId: string;
}

export interface SettingsBook extends SettingsGroupRef {
  readonly profile: ClubProfile;
}

export interface SettingsViewContext<Message = never> {
  /** The club whose book is open. Without one the modal is account settings. */
  readonly book: SettingsBook | null;
  readonly signedIn: boolean;
  readonly onClose: Message;
  /** The host owns the account page and passes its markup in, so this module
   *  keeps no second copy of the passkey and password forms. */
  readonly accountSection?: readonly Html[];
}

// Account security is global and belongs on the homepage. Reader settings mix
// a club-specific profile with controls for the currently open book.
const categoriesFor = (
  book: SettingsBook | null,
  signedIn: boolean,
): readonly { id: SettingsCategory; label: string }[] => {
  const reader = { id: "reader" as const, label: "Reader" };
  if (book !== null) {
    return [{ id: "user", label: "User" }, { id: "general", label: "General" }, reader];
  }
  return signedIn ? [{ id: "account", label: "Account" }, reader] : [reader];
};

export const settingsView = <Message>(
  model: SettingsModel,
  { book, signedIn, onClose, accountSection }: SettingsViewContext<Message>,
  h: HtmlBuilder<Message | SettingsMessage>,
): Html => {
  const categories = categoriesFor(book, signedIn);
  const category =
    model.category !== null && categories.some(({ id }) => id === model.category)
      ? model.category
      : (categories[0]?.id ?? "account");

  const settingDropdown = <T extends string>(
    dropdown: string,
    value: T,
    options: readonly RadioMenuOption<T>[],
    ariaLabel: string,
    toMessage: (value: T) => SettingsMessage,
  ): Html =>
    radioMenuView(h, {
      value,
      options,
      open: model.openDropdown === dropdown,
      label: ariaLabel,
      onToggle: ToggledSettingsDropdown({ dropdown }),
      onSelect: toMessage,
    });

  /** A setting explains itself through its heading and its control. `desc` is
   *  for the ones that cannot: a heading whose meaning is not obvious, or a
   *  caveat the control does not show. */
  const settingRow = (head: string, desc: string | null, control: Html): Html =>
    h.section(
      [h.Class("settings-item")],
      [
        h.div(
          [h.Class("settings-item-text")],
          [
            h.h2([h.Class("settings-item-head")], [head]),
            ...(desc === null ? [] : [h.p([h.Class("settings-item-desc")], [desc])]),
          ],
        ),
        h.div([h.Class("settings-item-control")], [control]),
      ],
    );

  const settingCheckbox = (
    label: string,
    checked: boolean,
    toMessage: (value: boolean) => SettingsMessage,
  ): Html =>
    h.label(
      [h.Class("settings-item settings-item--checkbox")],
      [
        h.div([h.Class("settings-item-text")], [h.h2([h.Class("settings-item-head")], [label])]),
        h.input([
          h.Type("checkbox"),
          h.Class("settings-checkbox"),
          h.Checked(checked),
          h.OnClick(toMessage(!checked)),
        ]),
      ],
    );

  const userSection = (open: SettingsBook): readonly Html[] => {
    const profile = open.profile;
    const displayName = model.displayName ?? profile.displayName;
    const avatarUrl =
      profile.avatarImageId === undefined
        ? null
        : avatarImagePath(profile.id, profile.avatarImageId);
    return [
      h.section(
        [h.Class("settings-item settings-user-profile")],
        [
          h.div(
            [h.Class("settings-user-avatar"), h.AriaLabel("Profile picture")],
            avatarUrl === null
              ? [h.span([], [profile.displayName.slice(0, 1).toUpperCase()])]
              : [sessionImageView({ src: avatarUrl, alt: "" }, h)],
          ),
          h.div(
            [h.Class("settings-item-text")],
            [h.h2([h.Class("settings-item-head")], ["Profile picture"])],
          ),
          h.div(
            [h.Class("settings-item-control")],
            [
              h.input([
                h.Id(AVATAR_INPUT_ID),
                h.Hidden(true),
                h.Type("file"),
                h.Accept(IMAGE_CONTENT_TYPES.join(",")),
                h.OnFileChange((files) =>
                  files[0] === undefined
                    ? CompletedSettingsAction()
                    : SelectedAvatarImage({ file: files[0] }),
                ),
              ]),
              h.button(
                [
                  h.Type("button"),
                  h.Class("settings-action"),
                  h.Disabled(model.uploadingAvatar || model.savingName),
                  h.OnClick(ChoseAvatarPhoto()),
                ],
                [model.uploadingAvatar ? "Uploading…" : "Choose photo"],
              ),
            ],
          ),
        ],
      ),
      h.section(
        [h.Class("settings-item settings-item--stacked")],
        [
          h.div(
            [h.Class("settings-item-text")],
            [
              h.h2([h.Class("settings-item-head")], ["Nickname"]),
              h.p([h.Class("settings-item-desc")], ["Per-club name"]),
            ],
          ),
          h.form(
            [
              h.Class("settings-text-submit-form"),
              h.OnSubmit(SubmittedDisplayName({ groupId: open.groupId, displayName })),
            ],
            [
              h.input([
                h.Value(displayName),
                h.Maxlength(MAX_DISPLAY_NAME_LENGTH),
                h.AriaLabel("Display name"),
                h.OnInput((value) => ChangedDisplayName({ value })),
              ]),
              h.button(
                [
                  h.Type("submit"),
                  h.Class("settings-action settings-text-submit-button"),
                  h.AriaLabel("Save display name"),
                  h.Title("Save display name (Enter)"),
                  h.Disabled(!canSaveDisplayName(model, profile)),
                ],
                [h.span([h.AriaHidden(true)], ["↵"])],
              ),
            ],
          ),
        ],
      ),
    ];
  };

  const generalSection = (): readonly Html[] => [
    settingRow(
      "Opening position",
      "Whether to sync reading position across browsers",
      settingDropdown(
        "readingPositionOpenPolicy",
        model.prefs.reader.readingPositionOpenPolicy,
        [
          { value: "prefer-sync", label: "Sync" },
          { value: "prefer-local", label: "Local" },
        ],
        "Opening reading position",
        (value) => ChoseOpeningPosition({ value }),
      ),
    ),
    settingCheckbox("Show profile pics", model.prefs.notes.showAvatars, (value) =>
      ToggledShowAvatars({ value }),
    ),
    settingCheckbox("Hashtags add tags", model.prefs.notes.hashtagsAddTags, (value) =>
      ToggledHashtagsAddTags({ value }),
    ),
    settingCheckbox("Show hashtags", model.prefs.notes.showHashtags, (value) =>
      ToggledShowHashtags({ value }),
    ),
  ];

  const pdfSection = (): readonly Html[] => [
    settingRow(
      "Page layout",
      null,
      settingDropdown(
        "pdfPageLayout",
        model.prefs.reader.pdfPageLayout,
        [
          { value: "single", label: "Single page" },
          { value: "auto", label: "Two pages" },
        ],
        "Reader page layout",
        (value) => ChosePdfPageLayout({ value }),
      ),
    ),
    settingRow(
      "Smart arrow keys",
      "Arrow keys try to scroll before turning page.",
      settingDropdown(
        "smartArrows",
        model.prefs.reader.smartArrows,
        [
          { value: "off", label: "Off" },
          { value: "smooth", label: "Smooth" },
          { value: "instant", label: "Instant" },
        ],
        "Reader smart arrow keys",
        (value) => ChoseSmartArrows({ value }),
      ),
    ),
  ];

  const appearanceSection = (): readonly Html[] => {
    const activeThemeId = model.prefs.appearance.themeId;
    const swatchTokens = (themeId: ThemeId) =>
      themeId === "custom"
        ? (model.prefs.appearance.customColors ?? resolveThemeTokens(model.prefs.appearance))
        : THEME_PRESETS[themeId];
    return [
      h.section(
        [h.Class("settings-item settings-item--stacked")],
        [
          h.div(
            [h.Class("settings-item-text")],
            [h.h2([h.Class("settings-item-head")], ["Theme"])],
          ),
          h.div(
            [h.Class("theme-swatch-grid"), h.Role("radiogroup"), h.AriaLabel("Theme")],
            ThemeId.literals.map((themeId) => {
              const tokens = swatchTokens(themeId);
              const active = themeId === activeThemeId;
              return h.button(
                [
                  h.Key(themeId),
                  h.Type("button"),
                  h.Class(active ? "theme-swatch is-active" : "theme-swatch"),
                  h.Role("radio"),
                  h.AriaChecked(active),
                  h.Title(THEME_LABELS[themeId]),
                  h.OnClick(ChoseTheme({ themeId })),
                ],
                [
                  h.span(
                    [h.Class("theme-swatch-preview"), h.AriaHidden(true)],
                    [
                      h.span([
                        h.Class("theme-swatch-chip"),
                        h.Style({ background: tokens.background }),
                      ]),
                      h.span([h.Class("theme-swatch-chip"), h.Style({ background: tokens.text })]),
                      h.span([h.Class("theme-swatch-chip"), h.Style({ background: tokens.link })]),
                      h.span([
                        h.Class("theme-swatch-chip"),
                        h.Style({ background: tokens.highlight }),
                      ]),
                    ],
                  ),
                  h.span([h.Class("theme-swatch-label")], [THEME_LABELS[themeId]]),
                ],
              );
            }),
          ),
        ],
      ),
      ...(activeThemeId === "custom"
        ? [
            h.section(
              [h.Class("settings-item settings-item--stacked")],
              [
                h.div(
                  [h.Class("settings-item-text")],
                  [
                    h.h2([h.Class("settings-item-head")], ["Custom colors"]),
                    h.p(
                      [h.Class("settings-item-desc")],
                      ['One color per line, as "name: #hexvalue".'],
                    ),
                  ],
                ),
                h.textarea(
                  [
                    h.Class("theme-config-input"),
                    h.Rows(THEME_TOKEN_KEYS.length),
                    h.Spellcheck(false),
                    h.AriaLabel("Custom theme configuration"),
                    h.Value(model.customThemeDraft),
                    h.OnInput((value) => ChangedCustomThemeConfig({ value })),
                    h.OnBlur(SubmittedCustomThemeConfig()),
                  ],
                  [],
                ),
                ...(model.customThemeErrors.length === 0
                  ? []
                  : [
                      h.ul(
                        [h.Class("theme-config-errors"), h.Role("alert")],
                        model.customThemeErrors.map((error, index) =>
                          h.li([h.Key(String(index))], [error]),
                        ),
                      ),
                    ]),
              ],
            ),
          ]
        : []),
    ];
  };

  const body = (): readonly Html[] => {
    if (category === "account") return accountSection ?? [];
    if (category === "user") return book === null ? [] : userSection(book);
    if (category === "general") return book === null ? [] : generalSection();
    return [...pdfSection(), ...appearanceSection()];
  };

  return modalView<Message | SettingsMessage>(
    { title: book === null ? "account settings" : "settings", onClose },
    h,
    [
      h.div([h.Class("modal-body settings-body")], body()),
      ...(categories.length > 1
        ? [
            modalTabsView<SettingsCategory, Message | SettingsMessage>(
              categories.map(({ id, label }) => ({ id, label, title: `${label} settings` })),
              category,
              (id) => ChoseSettingsCategory({ category: id }),
              h,
            ),
          ]
        : []),
    ],
  );
};

/** Shown in the club's presence modal, but kept here because the state it needs
 *  is settings state. */
export const backupControlsView = <Message>(
  model: SettingsModel,
  group: SettingsGroupRef,
  h: HtmlBuilder<Message | SettingsMessage>,
): Html => {
  const groupRef = groupUrlName(group);
  const { groupId } = group;
  const armedDownload = model.armedDownload?.groupId === groupId ? model.armedDownload : null;
  const restorePreview = model.restorePreview?.groupId === groupId ? model.restorePreview : null;
  const armed = model.backupBusy !== null || armedDownload !== null;

  const actionButton = (
    label: string,
    disabled: boolean,
    message: SettingsMessage,
    className = "settings-action",
  ): Html =>
    h.button(
      [h.Type("button"), h.Class(className), h.Disabled(disabled), h.OnClick(message)],
      [label],
    );

  const actionRow = (children: readonly Html[]): Html =>
    h.div([h.Class("settings-backup-actions")], children);

  return h.div(
    [h.Class("group-backup-controls")],
    [
      actionRow([
        actionButton(
          model.backupBusy === "download" ? "creating…" : "Backup notes",
          armed,
          RequestedBackupDownload({ groupId, groupRef }),
        ),
        h.input([
          h.Id(BACKUP_INPUT_ID),
          h.Hidden(true),
          h.Type("file"),
          h.Accept(`${BOOKCLUB_ARCHIVE_EXTENSION},${BOOKCLUB_ARCHIVE_CONTENT_TYPE}`),
          h.OnFileChange((files) =>
            files[0] === undefined
              ? CompletedSettingsAction()
              : SelectedBackupFile({ groupId, file: files[0] }),
          ),
        ]),
        actionButton("Restore notes", armed, ChoseRestoreFile()),
      ]),
      ...(armedDownload === null
        ? []
        : [
            h.dialog(
              [
                h.Class("backup-download-confirm"),
                h.Open(true),
                h.AriaLabel("Confirm notes backup"),
              ],
              [
                h.p(
                  [],
                  [
                    `This will download note data into a zip file of ${formatBytes(
                      armedDownload.size,
                    )}.`,
                  ],
                ),
                actionRow([
                  actionButton("Cancel", model.backupBusy !== null, CancelledBackupDownload()),
                  actionButton(
                    model.backupBusy === "download" ? "downloading…" : "Download",
                    model.backupBusy !== null,
                    ConfirmedBackupDownload({ groupId }),
                    "settings-action settings-backup-restore",
                  ),
                ]),
              ],
            ),
          ]),
      ...(restorePreview === null
        ? []
        : [
            h.div(
              [h.Class("settings-backup-preview"), h.Role("status")],
              [
                h.strong([], ["Replace all current notes?"]),
                h.span([], [restorePreviewSummary(restorePreview)]),
                h.p(
                  [],
                  [
                    "The restore process will replace ALL current notes and cannot be undone. Download a current backup first if needed.",
                  ],
                ),
                actionRow([
                  actionButton("Cancel", model.backupBusy !== null, CancelledBackupRestore()),
                  actionButton(
                    model.backupBusy === "restore" ? "restoring…" : "Restore exactly",
                    model.backupBusy !== null,
                    ConfirmedBackupRestore({ groupId, groupRef }),
                    "settings-action settings-backup-restore",
                  ),
                ]),
              ],
            ),
          ]),
    ],
  );
};
