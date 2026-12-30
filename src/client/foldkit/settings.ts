import { Effect, Schema, Semaphore, Stream } from "effect";
import { Command, type Update } from "foldkit";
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
  SmartArrows,
  UserPrefs,
  UserPrefsPatch,
  mergeUserPrefs,
} from "../../shared/types/userPrefs.ts";
import {
  type Appearance,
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
import { readLocal, readLocalText, removeLocal, writeLocal } from "../logic/storage.ts";
import { bookclubClient, requestApi } from "../logic/net/bookclubClient.ts";
import { buttonView } from "./button.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalTabsView, modalView } from "./modal.ts";
import { cachedSessionUser } from "./offlineCache.ts";
import { radioMenuView, type RadioMenuOption } from "./radioMenu.ts";
import { sessionImageView } from "./sessionImage.ts";
import { textSubmitView } from "./textSubmit.ts";
import { RaisedToast, errorToast, infoToast } from "./toast.ts";
import type { UserCommand } from "./userCommands.ts";

const AVATAR_INPUT_ID = "settings-avatar-input";
const BACKUP_INPUT_ID = "settings-backup-input";

const SettingsCategory = Schema.Literals(["account", "user", "general", "reader"]);
type SettingsCategory = typeof SettingsCategory.Type;

const Failure = { title: Schema.String, body: Schema.String };

/** Each names its club, because it outlives the modal it was made in. */
const PreparedBackup = { groupId: Schema.String, file: FoldkitFile.File };
const BackupRestorePreview = {
  ...PreparedBackup,
  clubName: Schema.String,
  notes: Schema.Number,
  images: Schema.Number,
  createdAt: Schema.String,
};

export const SettingsModel = Schema.Struct({
  /** Null until the reader picks a page: which pages exist depends on whether a book is open. */
  category: Schema.NullOr(SettingsCategory),
  prefs: UserPrefs,
  customThemeDraft: Schema.String,
  customThemeErrors: Schema.Array(Schema.String),
  openDropdown: Schema.NullOr(Schema.String),
  /** Null while the nickname field is untouched, so it follows the club profile. */
  displayName: Schema.NullOr(Schema.String),
  savingProfile: Schema.NullOr(Schema.Literals(["name", "avatar"])),
  backupBusy: Schema.NullOr(Schema.Literals(["download", "restore"])),
  preparedDownload: Schema.NullOr(Schema.Struct(PreparedBackup)),
  restorePreview: Schema.NullOr(Schema.Struct(BackupRestorePreview)),
});
export type SettingsModel = typeof SettingsModel.Type;

const PREFS_KEY = "bookclub.userPrefs:v1";

/** Preferences are local-first, so they apply on the first paint and with no connection. */
export const cachedUserPrefs = (): UserPrefs =>
  mergeUserPrefs(decode(UserPrefsPatch, readLocal(PREFS_KEY)));

/** A change the server has not taken yet, per reader because the next one to sign
 *  in on this device must not have it saved to their account. */
const unsentPrefsKey = (userId: string): string => `bookclub.userPrefs.unsent.${userId}`;

const themeConfig = (prefs: UserPrefs): string =>
  serializeThemeConfig(resolveThemeTokens(prefs.appearance));

export const initialSettingsModel = (prefs = cachedUserPrefs()): SettingsModel => ({
  category: null,
  prefs,
  customThemeDraft: themeConfig(prefs),
  customThemeErrors: [],
  openDropdown: null,
  displayName: null,
  savingProfile: null,
  backupBusy: null,
  preparedDownload: null,
  restorePreview: null,
});

export const OpenedSettings = m("OpenedSettings", { category: Schema.NullOr(SettingsCategory) });
const ChoseSettingsCategory = m("ChoseSettingsCategory", { category: SettingsCategory });
const ToggledSettingsDropdown = m("ToggledSettingsDropdown", { dropdown: Schema.String });
export const LoadedUserPrefs = m("LoadedUserPrefs", { prefs: UserPrefs });
export const ChangedPrefs = m("ChangedPrefs", { patch: UserPrefsPatch });
export const ChangedCustomThemeConfig = m("ChangedCustomThemeConfig", { value: Schema.String });
export const SubmittedCustomThemeConfig = m("SubmittedCustomThemeConfig");
const ChangedDisplayName = m("ChangedDisplayName", { value: Schema.String });
const SubmittedDisplayName = m("SubmittedDisplayName", {
  groupId: Schema.String,
  displayName: Schema.String,
});
export const SavedClubProfile = m("SavedClubProfile", { profile: ClubProfile });
const SelectedAvatarImage = m("SelectedAvatarImage", { file: FoldkitFile.File });
export const UploadedAvatar = m("UploadedAvatar", { imageId: Schema.String });
const FailedProfileSave = m("FailedProfileSave", Failure);
export const RequestedBackupDownload = m("RequestedBackupDownload", {
  groupId: Schema.String,
  groupRef: Schema.String,
});
const PreparedBackupDownload = m("PreparedBackupDownload", PreparedBackup);
const CancelledBackupDownload = m("CancelledBackupDownload");
const ConfirmedBackupDownload = m("ConfirmedBackupDownload");
const SavedBackupDownload = m("SavedBackupDownload", { name: Schema.String });
export const SelectedBackupFile = m("SelectedBackupFile", PreparedBackup);
export const PreviewedBackup = m("PreviewedBackup", BackupRestorePreview);
const CancelledBackupRestore = m("CancelledBackupRestore");
const ConfirmedBackupRestore = m("ConfirmedBackupRestore", { groupRef: Schema.String });
const RestoredBackup = m("RestoredBackup", { notes: Schema.Number, images: Schema.Number });
const FailedBackup = m("FailedBackup", Failure);
const RequestedFilePicker = m("RequestedFilePicker", { inputId: Schema.String });
const CompletedSettingsAction = m("CompletedSettingsAction");

const SettingsMessage = Schema.Union([
  OpenedSettings,
  ChoseSettingsCategory,
  ToggledSettingsDropdown,
  LoadedUserPrefs,
  ChangedPrefs,
  ChangedCustomThemeConfig,
  SubmittedCustomThemeConfig,
  ChangedDisplayName,
  SubmittedDisplayName,
  SavedClubProfile,
  SelectedAvatarImage,
  UploadedAvatar,
  FailedProfileSave,
  RequestedBackupDownload,
  PreparedBackupDownload,
  CancelledBackupDownload,
  ConfirmedBackupDownload,
  SavedBackupDownload,
  SelectedBackupFile,
  PreviewedBackup,
  CancelledBackupRestore,
  ConfirmedBackupRestore,
  RestoredBackup,
  FailedBackup,
  RequestedFilePicker,
  CompletedSettingsAction,
]);
export type SettingsMessage = typeof SettingsMessage.Type;

export const isSettingsMessage = tagGuard(SettingsMessage);

/** A first customization starts from whatever is showing, not from a blank slate. */
export const choseTheme = (appearance: Appearance, themeId: ThemeId) =>
  ChangedPrefs({
    patch: {
      appearance:
        themeId === "custom"
          ? { themeId, customColors: appearance.customColors ?? resolveThemeTokens(appearance) }
          : { themeId },
    },
  });

export const settingsUserCommands = ({
  prefs: { appearance, notes, reader },
}: SettingsModel): readonly UserCommand<SettingsMessage>[] => {
  const opensLocally = reader.readingPositionOpenPolicy === "prefer-local";
  const setting = (id: string, title: string, patch: UserPrefsPatch) => ({
    id: `settings.${id}`,
    title,
    category: "Settings",
    message: ChangedPrefs({ patch }),
  });
  return [
    ...ThemeId.literals
      .filter((themeId) => themeId !== appearance.themeId)
      .map((themeId) => ({
        id: `theme.${themeId}`,
        title: `Use ${THEME_LABELS[themeId]} theme`,
        category: "Appearance",
        message: choseTheme(appearance, themeId),
      })),
    setting("avatars", notes.showAvatars ? "Hide profile pictures" : "Show profile pictures", {
      notes: { showAvatars: !notes.showAvatars },
    }),
    setting("hashtags", notes.showHashtags ? "Hide hashtags" : "Show hashtags", {
      notes: { showHashtags: !notes.showHashtags },
    }),
    setting(
      "hashtag-tags",
      notes.hashtagsAddTags ? "Stop adding tags from hashtags" : "Add tags from hashtags",
      { notes: { hashtagsAddTags: !notes.hashtagsAddTags } },
    ),
    setting(
      "opening-position",
      opensLocally ? "Sync position when opening a book" : "Use local position when opening a book",
      { reader: { readingPositionOpenPolicy: opensLocally ? "prefer-sync" : "prefer-local" } },
    ),
    ...SmartArrows.literals
      .filter((value) => value !== reader.smartArrows)
      .map((value) =>
        setting(`smart-arrows.${value}`, `Smart arrow keys: ${value}`, {
          reader: { smartArrows: value },
        }),
      ),
  ];
};

const showPrefs = (prefs: UserPrefs): void => {
  writeLocal(PREFS_KEY, prefs);
  applyTheme(prefs.appearance);
};

/** One request at a time, so the server cannot apply two in the wrong order. Whoever
 *  waited sends what is unsent by then, for whoever is signed in by then. */
const sendUnsentPrefs = Semaphore.makeUnsafe(1).withPermit(
  Effect.gen(function* () {
    const user = cachedSessionUser();
    if (user === null) return;
    const key = unsentPrefsKey(user.id);
    const sent = readLocalText(key);
    const unsent = decode(UserPrefsPatch, readLocal(key));
    if (unsent === null) return;
    const client = yield* bookclubClient;
    yield* client.accounts.setPrefs({ payload: { prefs: mergeUserPrefs(unsent) } });
    if (readLocalText(key) === sent) removeLocal(key);
  }),
);

export const SaveUserPrefs = Command.define("SaveUserPrefs", {
  args: { prefs: UserPrefs },
  messages: [CompletedSettingsAction],
  execute: ({ prefs }) =>
    Effect.suspend(() => {
      const user = cachedSessionUser();
      showPrefs(prefs);
      if (user !== null) writeLocal(unsentPrefsKey(user.id), prefs);
      return sendUnsentPrefs.pipe(Effect.ignore, Effect.as(CompletedSettingsAction()));
    }),
});

/** A failed round trip stays silent, because the local copy already applies. */
export const LoadUserPrefs = Command.define("LoadUserPrefs", {
  messages: [LoadedUserPrefs, CompletedSettingsAction],
  execute: Effect.gen(function* () {
    const user = cachedSessionUser();
    if (user === null) return CompletedSettingsAction();
    yield* sendUnsentPrefs;
    const before = readLocalText(PREFS_KEY);
    const client = yield* bookclubClient;
    const { prefs } = yield* client.accounts.prefs({});
    // Either would make this answer older than what is on screen.
    if (readLocalText(PREFS_KEY) !== before || cachedSessionUser()?.id !== user.id)
      return CompletedSettingsAction();
    showPrefs(prefs);
    return LoadedUserPrefs({ prefs });
  }).pipe(Effect.orElseSucceed(() => CompletedSettingsAction())),
});

/** This path takes the club's `groupId` where every other club call takes its URL reference. */
const SaveClubProfile = Command.define("SaveClubProfile", {
  args: { groupId: Schema.String, displayName: Schema.String },
  messages: [SavedClubProfile, FailedProfileSave],
  execute: ({ groupId, displayName }) =>
    requestApi(
      (client) =>
        client.accounts.setClubProfile({ params: { groupRef: groupId }, payload: { displayName } }),
      ({ profile }) => SavedClubProfile({ profile }),
      () =>
        FailedProfileSave({
          title: "Name update failed",
          body: "Couldn't update your name for this club.",
        }),
    ),
});

const UploadAvatarImage = Command.define("UploadAvatarImage", {
  args: { file: FoldkitFile.File },
  messages: [UploadedAvatar, FailedProfileSave],
  execute: ({ file }) => {
    const payload = new FormData();
    payload.append(UPLOAD_FILE_FIELD, file);
    return requestApi(
      (client) => client.accounts.uploadAvatar({ payload }),
      ({ id }) => UploadedAvatar({ imageId: id }),
      () =>
        FailedProfileSave({
          title: "Photo upload failed",
          body: "Try a smaller image or a different file.",
        }),
    );
  },
});

const OpenFilePicker = Command.define("OpenFilePicker", {
  args: { inputId: Schema.String },
  messages: [CompletedSettingsAction],
  execute: ({ inputId }) =>
    Effect.sync(() => {
      document.getElementById(inputId)?.click();
      return CompletedSettingsAction();
    }),
});

/** The archive is built server-side and only then offered, so the reader is told
 *  how big the download is before it starts. */
const PrepareGroupBackup = Command.define("PrepareGroupBackup", {
  args: { groupId: Schema.String, groupRef: Schema.String },
  messages: [PreparedBackupDownload, FailedBackup],
  execute: ({ groupId, groupRef }) =>
    requestApi(
      (client) =>
        client.groups
          .exportBackup({ params: { groupRef } })
          .pipe(Effect.flatMap((stream) => Stream.runCollect(stream))),
      (chunks) => {
        // SAFETY: the response stream yields Uint8Array chunks backed by ArrayBuffer, not SharedArrayBuffer.
        const parts = [...chunks] as BlobPart[];
        const file = new File(parts, `notes${BOOKCLUB_ARCHIVE_EXTENSION}`, {
          type: BOOKCLUB_ARCHIVE_CONTENT_TYPE,
        });
        return PreparedBackupDownload({ groupId, file });
      },
      () => FailedBackup({ title: "Backup failed", body: "Couldn't create the notes backup." }),
    ),
});

const SaveGroupBackupFile = Command.define("SaveGroupBackupFile", {
  args: { file: FoldkitFile.File },
  messages: [SavedBackupDownload, FailedBackup],
  execute: ({ file }) =>
    Effect.tryPromise(() => saveGroupBackup(file)).pipe(
      Effect.as(SavedBackupDownload({ name: file.name })),
      Effect.orElseSucceed(() =>
        FailedBackup({ title: "Backup failed", body: "Couldn't save the notes backup." }),
      ),
    ),
});

/** A chosen archive is decoded and checked against the club it would land in
 *  before anything is offered to replace. */
const PreviewBackupArchive = Command.define("PreviewBackupArchive", {
  args: PreparedBackup,
  messages: [PreviewedBackup, RaisedToast],
  execute: ({ groupId, file }) => {
    const refused = (title: string, message: string) =>
      RaisedToast({ type: "error", title, message });
    const invalid = refused("Invalid backup", "This file isn't a supported Bookclub backup.");
    return Effect.tryPromise(() => previewGroupBackup(file)).pipe(
      Effect.map((result) => {
        if (!result.ok) return invalid;
        const { club, notes, images, createdAt } = result.value.manifest;
        return club.id === groupId
          ? PreviewedBackup({
              groupId,
              file,
              clubName: club.name,
              notes: notes.length,
              images: images.length,
              createdAt,
            })
          : refused("Different club", "This backup belongs to a different club.");
      }),
      // A file moved or changed since it was picked cannot be read at all.
      Effect.orElseSucceed(() => invalid),
    );
  },
});

const RestoreGroupBackup = Command.define("RestoreGroupBackup", {
  args: { groupRef: Schema.String, file: FoldkitFile.File },
  messages: [RestoredBackup, FailedBackup],
  execute: ({ groupRef, file }) => {
    const payload = new FormData();
    payload.append(UPLOAD_FILE_FIELD, file);
    return requestApi(
      (client) => client.groups.restoreBackup({ params: { groupRef }, payload }),
      ({ notes, images }) => RestoredBackup({ notes, images }),
      () => FailedBackup({ title: "Restore failed", body: "No notes were replaced." }),
    );
  },
});

type Fold = Update.Return<SettingsModel, SettingsMessage | typeof RaisedToast.Type>;

const samePrefs = Schema.toEquivalence(UserPrefs);

const withPrefs = (model: SettingsModel, prefs: UserPrefs): SettingsModel =>
  prefs.appearance === model.prefs.appearance
    ? { ...model, prefs }
    : { ...model, prefs, customThemeDraft: themeConfig(prefs), customThemeErrors: [] };

export const counted = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

export const updateSettings = (model: SettingsModel, message: SettingsMessage): Fold => {
  switch (message._tag) {
    case "OpenedSettings":
      return [
        {
          ...initialSettingsModel(model.prefs),
          category: message.category,
          // What is still running outlives the modal, and ends with its own answer.
          savingProfile: model.savingProfile,
          backupBusy: model.backupBusy,
        },
        [],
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
      return [samePrefs(message.prefs, model.prefs) ? model : withPrefs(model, message.prefs), []];
    case "ChangedPrefs": {
      const { reader, notes, appearance } = message.patch;
      const prefs = {
        reader: { ...model.prefs.reader, ...reader },
        notes: { ...model.prefs.notes, ...notes },
        appearance:
          appearance === undefined
            ? model.prefs.appearance
            : { ...model.prefs.appearance, ...appearance },
      };
      return [{ ...withPrefs(model, prefs), openDropdown: null }, [SaveUserPrefs({ prefs })]];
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
      return [{ ...model, prefs, customThemeErrors: errors }, [SaveUserPrefs({ prefs })]];
    }
    case "ChangedDisplayName":
      return [{ ...model, displayName: message.value }, []];
    case "SubmittedDisplayName":
      return [
        { ...model, savingProfile: "name" },
        [SaveClubProfile({ groupId: message.groupId, displayName: message.displayName.trim() })],
      ];
    case "SavedClubProfile": {
      const { displayName } = message.profile;
      return [
        {
          ...model,
          savingProfile: null,
          // Back to following the profile, unless another name was typed since.
          displayName: model.displayName?.trim() === displayName ? null : model.displayName,
        },
        [infoToast("Name updated", `You'll appear as ${displayName} in this club.`)],
      ];
    }
    case "SelectedAvatarImage":
      return [{ ...model, savingProfile: "avatar" }, [UploadAvatarImage({ file: message.file })]];
    case "UploadedAvatar":
      return [
        { ...model, savingProfile: null },
        [infoToast("Photo updated", "Your profile picture is now visible in your clubs.")],
      ];
    case "FailedProfileSave":
      return [{ ...model, savingProfile: null }, [errorToast(message.title, message.body)]];
    case "RequestedBackupDownload":
      return [
        { ...model, backupBusy: "download" },
        [PrepareGroupBackup({ groupId: message.groupId, groupRef: message.groupRef })],
      ];
    case "PreparedBackupDownload": {
      const { groupId, file } = message;
      return [{ ...model, backupBusy: null, preparedDownload: { groupId, file } }, []];
    }
    case "CancelledBackupDownload":
      return [{ ...model, preparedDownload: null }, []];
    case "ConfirmedBackupDownload":
      return model.preparedDownload === null
        ? [model, []]
        : [
            { ...model, backupBusy: "download" },
            [SaveGroupBackupFile({ file: model.preparedDownload.file })],
          ];
    case "SavedBackupDownload":
      return [
        { ...model, backupBusy: null, preparedDownload: null },
        [
          infoToast(
            "Backup created",
            isNative ? `${message.name} was saved to Documents.` : `${message.name} downloaded.`,
          ),
        ],
      ];
    case "SelectedBackupFile":
      return [model, [PreviewBackupArchive({ groupId: message.groupId, file: message.file })]];
    case "PreviewedBackup": {
      const { _tag, ...restorePreview } = message;
      return [{ ...model, restorePreview }, []];
    }
    case "CancelledBackupRestore":
      return [{ ...model, restorePreview: null }, []];
    case "ConfirmedBackupRestore":
      return model.restorePreview === null
        ? [model, []]
        : [
            { ...model, backupBusy: "restore" },
            [RestoreGroupBackup({ groupRef: message.groupRef, file: model.restorePreview.file })],
          ];
    case "RestoredBackup":
      return [
        { ...model, backupBusy: null, restorePreview: null },
        [
          infoToast(
            "Notes restored",
            `Restored ${counted(message.notes, "note")} and ${counted(message.images, "image")}.`,
          ),
        ],
      ];
    case "FailedBackup":
      return [{ ...model, backupBusy: null }, [errorToast(message.title, message.body)]];
    case "RequestedFilePicker":
      return [model, [OpenFilePicker({ inputId: message.inputId })]];
    case "CompletedSettingsAction":
      return [model, []];
  }
};

export interface SettingsGroupRef {
  readonly groupId: string;
  readonly slug: string;
  readonly publicId: string;
}

export interface SettingsBook extends SettingsGroupRef {
  readonly profile: ClubProfile;
}

export interface SettingsViewContext<Message> {
  /** The club whose book is open. Without one the modal is account settings. */
  readonly book: SettingsBook | null;
  readonly signedIn: boolean;
  readonly onClose: Message;
  readonly accountSection: readonly Html[];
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

const filePickerView = <Message>(
  h: HtmlBuilder<Message | typeof CompletedSettingsAction.Type>,
  id: string,
  accept: string,
  onPick: (file: File) => Message,
): Html =>
  h.input([
    h.Id(id),
    h.Hidden(true),
    h.Type("file"),
    h.Accept(accept),
    h.OnFileChange(([file]) => (file === undefined ? CompletedSettingsAction() : onPick(file))),
  ]);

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

  const settingText = (head: string, desc: string | null = null): Html =>
    h.div(
      [h.Class("settings-item-text")],
      [
        h.h2([h.Class("settings-item-head")], [head]),
        desc === null ? null : h.p([h.Class("settings-item-desc")], [desc]),
      ],
    );

  const stackedSetting = (text: Html, ...content: readonly Html[]): Html =>
    h.section([h.Class("settings-item settings-item--stacked")], [text, ...content]);

  const settingDropdown = <T extends string>(
    text: Html,
    dropdown: string,
    label: string,
    value: T,
    options: readonly RadioMenuOption<T>[],
    onSelect: (value: T) => SettingsMessage,
  ): Html =>
    h.section(
      [h.Class("settings-item")],
      [
        text,
        h.div(
          [h.Class("settings-item-control")],
          [
            radioMenuView(h, {
              value,
              options,
              open: model.openDropdown === dropdown,
              label,
              onToggle: ToggledSettingsDropdown({ dropdown }),
              onSelect,
            }),
          ],
        ),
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
        settingText(label),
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
          settingText("Profile picture"),
          h.div(
            [h.Class("settings-item-control")],
            [
              filePickerView(h, AVATAR_INPUT_ID, IMAGE_CONTENT_TYPES.join(","), (file) =>
                SelectedAvatarImage({ file }),
              ),
              buttonView(
                h,
                {
                  className: "settings-action",
                  disabled: model.savingProfile !== null,
                  onClick: RequestedFilePicker({ inputId: AVATAR_INPUT_ID }),
                },
                [model.savingProfile === "avatar" ? "Uploading…" : "Choose photo"],
              ),
            ],
          ),
        ],
      ),
      stackedSetting(
        settingText("Nickname", "Per-club name"),
        textSubmitView(h, {
          input: [
            h.Value(displayName),
            h.Maxlength(MAX_DISPLAY_NAME_LENGTH),
            h.AriaLabel("Display name"),
            h.OnInput((value) => ChangedDisplayName({ value })),
          ],
          action: "Save display name",
          disabled:
            model.savingProfile !== null ||
            displayName.trim() === "" ||
            displayName.trim() === profile.displayName,
          onSubmit: SubmittedDisplayName({ groupId: open.groupId, displayName }),
        }),
      ),
    ];
  };

  const generalSection = (): readonly Html[] => [
    settingDropdown(
      settingText("Opening position", "Whether to sync reading position across browsers"),
      "readingPositionOpenPolicy",
      "Opening reading position",
      model.prefs.reader.readingPositionOpenPolicy,
      [
        { value: "prefer-sync", label: "Sync" },
        { value: "prefer-local", label: "Local" },
      ],
      (value) => ChangedPrefs({ patch: { reader: { readingPositionOpenPolicy: value } } }),
    ),
    settingCheckbox("Show profile pics", model.prefs.notes.showAvatars, (value) =>
      ChangedPrefs({ patch: { notes: { showAvatars: value } } }),
    ),
    settingCheckbox("Hashtags add tags", model.prefs.notes.hashtagsAddTags, (value) =>
      ChangedPrefs({ patch: { notes: { hashtagsAddTags: value } } }),
    ),
    settingCheckbox("Show hashtags", model.prefs.notes.showHashtags, (value) =>
      ChangedPrefs({ patch: { notes: { showHashtags: value } } }),
    ),
  ];

  const pdfSection = (): readonly Html[] => [
    settingDropdown(
      settingText("Page layout"),
      "pdfPageLayout",
      "Reader page layout",
      model.prefs.reader.pdfPageLayout,
      [
        { value: "single", label: "Single page" },
        { value: "auto", label: "Two pages" },
      ],
      (value) => ChangedPrefs({ patch: { reader: { pdfPageLayout: value } } }),
    ),
    settingDropdown(
      settingText("Smart arrow keys", "Arrow keys try to scroll before turning page."),
      "smartArrows",
      "Reader smart arrow keys",
      model.prefs.reader.smartArrows,
      [
        { value: "off", label: "Off" },
        { value: "smooth", label: "Smooth" },
        { value: "instant", label: "Instant" },
      ],
      (value) => ChangedPrefs({ patch: { reader: { smartArrows: value } } }),
    ),
  ];

  const appearanceSection = (): readonly Html[] => {
    const { appearance } = model.prefs;
    return [
      stackedSetting(
        settingText("Theme"),
        h.div(
          [h.Class("theme-swatch-grid"), h.Role("radiogroup"), h.AriaLabel("Theme")],
          ThemeId.literals.map((themeId) => {
            const tokens =
              themeId === "custom"
                ? (appearance.customColors ?? resolveThemeTokens(appearance))
                : THEME_PRESETS[themeId];
            const active = themeId === appearance.themeId;
            return buttonView(
              h,
              {
                className: active ? "theme-swatch is-active" : "theme-swatch",
                title: THEME_LABELS[themeId],
                onClick: choseTheme(appearance, themeId),
                attributes: [h.Key(themeId), h.Role("radio"), h.AriaChecked(active)],
              },
              [
                h.span(
                  [h.Class("theme-swatch-preview"), h.AriaHidden(true)],
                  [tokens.background, tokens.text, tokens.link, tokens.highlight].map(
                    (background) => h.span([h.Class("theme-swatch-chip"), h.Style({ background })]),
                  ),
                ),
                h.span([h.Class("theme-swatch-label")], [THEME_LABELS[themeId]]),
              ],
            );
          }),
        ),
      ),
      appearance.themeId === "custom"
        ? stackedSetting(
            settingText("Custom colors", 'One color per line, as "name: #hexvalue".'),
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
            model.customThemeErrors.length === 0
              ? null
              : h.ul(
                  [h.Class("theme-config-errors"), h.Role("alert")],
                  model.customThemeErrors.map((error, index) =>
                    h.li([h.Key(String(index))], [error]),
                  ),
                ),
          )
        : null,
    ];
  };

  const body = (): readonly Html[] => {
    if (category === "account") return accountSection;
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

export const backupControlsView = <Message>(
  model: SettingsModel,
  group: SettingsGroupRef,
  h: HtmlBuilder<Message | SettingsMessage>,
): Html => {
  const groupRef = groupUrlName(group);
  const { groupId } = group;
  const prepared = model.preparedDownload?.groupId === groupId ? model.preparedDownload.file : null;
  const preview = model.restorePreview?.groupId === groupId ? model.restorePreview : null;
  const busy = model.backupBusy !== null;

  const actionButton = (
    label: string,
    disabled: boolean,
    message: SettingsMessage,
    className = "settings-action",
  ): Html => buttonView(h, { className, disabled, onClick: message }, [label]);

  const actionRow = (children: readonly Html[]): Html =>
    h.div([h.Class("settings-backup-actions")], children);

  return h.div(
    [h.Class("group-backup-controls")],
    [
      actionRow([
        actionButton(
          model.backupBusy === "download" ? "creating…" : "Backup notes",
          busy || prepared !== null,
          RequestedBackupDownload({ groupId, groupRef }),
        ),
        filePickerView(
          h,
          BACKUP_INPUT_ID,
          `${BOOKCLUB_ARCHIVE_EXTENSION},${BOOKCLUB_ARCHIVE_CONTENT_TYPE}`,
          (file) => SelectedBackupFile({ groupId, file }),
        ),
        actionButton(
          "Restore notes",
          busy || prepared !== null,
          RequestedFilePicker({ inputId: BACKUP_INPUT_ID }),
        ),
      ]),
      prepared === null
        ? null
        : h.dialog(
            [h.Class("backup-download-confirm"), h.Open(true), h.AriaLabel("Confirm notes backup")],
            [
              h.p(
                [],
                [`This will download note data into a zip file of ${formatBytes(prepared.size)}.`],
              ),
              actionRow([
                actionButton("Cancel", busy, CancelledBackupDownload()),
                actionButton(
                  model.backupBusy === "download" ? "downloading…" : "Download",
                  busy,
                  ConfirmedBackupDownload(),
                  "settings-action settings-backup-restore",
                ),
              ]),
            ],
          ),
      preview === null
        ? null
        : h.div(
            [h.Class("settings-backup-preview"), h.Role("status")],
            [
              h.strong([], ["Replace all current notes?"]),
              h.span(
                [],
                [
                  `${preview.clubName} · ${counted(preview.notes, "note")} · ${counted(preview.images, "image")} · ${new Date(
                    preview.createdAt,
                  ).toLocaleString()}`,
                ],
              ),
              h.p(
                [],
                [
                  "The restore process will replace ALL current notes and cannot be undone. Download a current backup first if needed.",
                ],
              ),
              actionRow([
                actionButton("Cancel", busy, CancelledBackupRestore()),
                actionButton(
                  model.backupBusy === "restore" ? "restoring…" : "Restore exactly",
                  busy,
                  ConfirmedBackupRestore({ groupRef }),
                  "settings-action settings-backup-restore",
                ),
              ]),
            ],
          ),
    ],
  );
};
