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
  ThemeTokenKey,
  type ThemeTokens,
  isHexColor,
  resolveThemeTokens,
} from "../../shared/types/theme.ts";
import { previewGroupBackup, saveGroupBackup } from "../logic/groups/backupAccess.ts";
import { applyTheme } from "../logic/theme.ts";
import { isNative } from "../logic/net/api.ts";
import { readLocal, readLocalText, removeLocal, writeLocal } from "../logic/storage.ts";
import { bookclubClient, requestApi } from "../logic/net/bookclubClient.ts";
import { buttonView } from "./button.ts";
import { tagGuard } from "./messageGuard.ts";
import { type ModalTab, modalTabsView, modalView, tabPanelAttributes } from "./modal.ts";
import { cachedSessionUser } from "./offlineCache.ts";
import { radioAttributes, segmentsView } from "./segments.ts";
import { sessionImageView } from "./sessionImage.ts";
import { RaisedToast, errorToast, infoToast } from "./toast.ts";
import type { UserCommand } from "./userCommands.ts";

const AVATAR_INPUT_ID = "settings-avatar-input";
const BACKUP_INPUT_ID = "settings-backup-input";

const SettingsCategory = Schema.Literals(["account", "you", "notes", "reading", "theme"]);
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
  /** The hex value being typed, which may not be a colour yet. */
  colorDraft: Schema.NullOr(Schema.Struct({ token: ThemeTokenKey, value: Schema.String })),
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

export const initialSettingsModel = (prefs = cachedUserPrefs()): SettingsModel => ({
  category: null,
  prefs,
  colorDraft: null,
  displayName: null,
  savingProfile: null,
  backupBusy: null,
  preparedDownload: null,
  restorePreview: null,
});

export const OpenedSettings = m("OpenedSettings", { category: Schema.NullOr(SettingsCategory) });
const ChoseSettingsCategory = m("ChoseSettingsCategory", { category: SettingsCategory });
const LoadedUserPrefs = m("LoadedUserPrefs", { prefs: UserPrefs });
export const ChangedPrefs = m("ChangedPrefs", { patch: UserPrefsPatch });
export const ChangedCustomColor = m("ChangedCustomColor", {
  token: ThemeTokenKey,
  value: Schema.String,
});
const LeftCustomColor = m("LeftCustomColor");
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
  LoadedUserPrefs,
  ChangedPrefs,
  ChangedCustomColor,
  LeftCustomColor,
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
        category: "Settings",
        message: choseTheme(appearance, themeId),
      })),
    setting("avatars", notes.showAvatars ? "Hide profile pictures" : "Show profile pictures", {
      notes: { showAvatars: !notes.showAvatars },
    }),
    setting("hashtags", notes.showHashtags ? "Hide tags" : "Show tags", {
      notes: { showHashtags: !notes.showHashtags },
    }),
    setting(
      "hashtag-tags",
      notes.hashtagsAddTags ? "Stop turning #words into tags" : "Turn #words into tags",
      { notes: { hashtagsAddTags: !notes.hashtagsAddTags } },
    ),
    setting(
      "opening-position",
      `Open books where I left off on ${opensLocally ? "any" : "this"} device`,
      { reader: { readingPositionOpenPolicy: opensLocally ? "prefer-sync" : "prefer-local" } },
    ),
    ...SmartArrows.literals
      .filter((value) => value !== reader.smartArrows)
      .map((value) =>
        setting(`smart-arrows.${value}`, `Arrow keys scroll before turning: ${value}`, {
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
      return [{ ...model, category: message.category }, []];
    case "LoadedUserPrefs":
      return [
        samePrefs(message.prefs, model.prefs) ? model : { ...model, prefs: message.prefs },
        [],
      ];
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
      return [{ ...model, prefs }, [SaveUserPrefs({ prefs })]];
    }
    case "ChangedCustomColor": {
      const { token, value } = message;
      const typed = { ...model, colorDraft: { token, value } };
      return isHexColor(value)
        ? updateSettings(
            typed,
            ChangedPrefs({
              patch: {
                appearance: {
                  themeId: "custom",
                  customColors: { ...resolveThemeTokens(model.prefs.appearance), [token]: value },
                },
              },
            }),
          )
        : [typed, []];
    }
    case "LeftCustomColor":
      return [{ ...model, colorDraft: null }, []];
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
        [infoToast("Name updated", displayName)],
      ];
    }
    case "SelectedAvatarImage":
      return [{ ...model, savingProfile: "avatar" }, [UploadAvatarImage({ file: message.file })]];
    case "UploadedAvatar":
      return [{ ...model, savingProfile: null }, [infoToast("Photo updated", "")]];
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

interface SettingsClub {
  readonly groupId: string;
  readonly name: string;
  readonly profile: ClubProfile;
}

interface SettingsViewContext<Message> {
  readonly club: SettingsClub | null;
  readonly signedIn: boolean;
  readonly docked: boolean;
  readonly onClose: Message;
  readonly accountSection: readonly Html[];
}

const categoriesFor = (
  inClub: boolean,
  signedIn: boolean,
): readonly [ModalTab<SettingsCategory>, ...ModalTab<SettingsCategory>[]] => {
  const shared = [
    { id: "reading", label: "Reading" },
    { id: "theme", label: "Theme" },
  ] as const;
  if (inClub) return [{ id: "you", label: "You" }, { id: "notes", label: "Notes" }, ...shared];
  return signedIn
    ? [{ id: "account", label: "Account" }, { id: "notes", label: "Notes" }, ...shared]
    : [{ id: "notes", label: "Notes" }, ...shared];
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

const headingView = <Message>(h: HtmlBuilder<Message>, text: string): Html =>
  h.h3([h.Class("settings-item-head")], [text]);

const profileView = <Message>(
  model: SettingsModel,
  { groupId, name, profile }: SettingsClub,
  h: HtmlBuilder<Message | SettingsMessage>,
): readonly Html[] => {
  const displayName = model.displayName ?? profile.displayName;
  return [
    h.section(
      [h.Class("settings-item settings-user-profile")],
      [
        h.div(
          [h.Class("settings-user-avatar"), h.AriaHidden(true)],
          [
            profile.avatarImageId === undefined
              ? profile.displayName.slice(0, 1).toUpperCase()
              : sessionImageView(
                  { src: avatarImagePath(profile.id, profile.avatarImageId), alt: "" },
                  h,
                ),
          ],
        ),
        h.div(
          [],
          [
            headingView(h, "Picture"),
            filePickerView(h, AVATAR_INPUT_ID, IMAGE_CONTENT_TYPES.join(","), (file) =>
              SelectedAvatarImage({ file }),
            ),
            buttonView(
              h,
              {
                disabled: model.savingProfile !== null,
                onClick: RequestedFilePicker({ inputId: AVATAR_INPUT_ID }),
              },
              [model.savingProfile === "avatar" ? "Uploading…" : "Choose photo"],
            ),
          ],
        ),
      ],
    ),
    h.form(
      [h.Class("settings-item"), h.OnSubmit(SubmittedDisplayName({ groupId, displayName }))],
      [
        h.label(
          [h.Class("settings-item-head"), h.For("settings-display-name")],
          [`Name in ${name}`],
        ),
        h.div(
          [h.Class("joined-field")],
          [
            h.input([
              h.Id("settings-display-name"),
              h.Value(displayName),
              h.Maxlength(MAX_DISPLAY_NAME_LENGTH),
              h.OnInput((value) => ChangedDisplayName({ value })),
            ]),
            h.button(
              [
                h.Type("submit"),
                h.Class("primary-button"),
                h.Disabled(
                  model.savingProfile !== null ||
                    displayName.trim() === "" ||
                    displayName.trim() === profile.displayName,
                ),
              ],
              ["Save"],
            ),
          ],
        ),
      ],
    ),
  ];
};

/** A page of the book beside two notes, in the theme's own colours. */
const themePreviewView = <Message>(h: HtmlBuilder<Message>, tokens: ThemeTokens): Html => {
  const note = h.span([h.Class("theme-preview-note")], [h.span([], []), h.span([], [])]);
  return h.span(
    [
      h.Class("theme-preview"),
      h.AriaHidden(true),
      h.Style(
        Object.fromEntries(THEME_TOKEN_KEYS.map((token) => [`--color-${token}`, tokens[token]])),
      ),
    ],
    [
      h.span(
        [h.Class("theme-preview-page")],
        ["I stuffed a shirt or two into my ", h.mark([], ["old carpet-bag"]), ", tucked it"],
      ),
      h.span([h.Class("theme-preview-notes")], [note, note]),
    ],
  );
};

/** The colour picker reads only the six-digit form. */
const sixDigitHex = (value: string): string =>
  value.length === 4 ? value.replaceAll(/[0-9a-f]/giu, "$&$&") : value;

const customColorView = <Message>(
  model: SettingsModel,
  token: ThemeTokenKey,
  h: HtmlBuilder<Message | SettingsMessage>,
): Html => {
  const saved = resolveThemeTokens(model.prefs.appearance)[token];
  const typed = model.colorDraft?.token === token ? model.colorDraft.value : saved;
  const onInput = h.OnInput((value) => ChangedCustomColor({ token, value }));
  return h.div(
    [h.Key(token), h.Class("custom-color")],
    [
      h.label([h.For(`custom-color-${token}`)], [token]),
      h.input([
        h.Id(`custom-color-${token}`),
        h.Class("custom-color-hex"),
        h.Type("text"),
        h.Maxlength(7),
        h.Spellcheck(false),
        h.Value(typed),
        h.AriaInvalid(!isHexColor(typed)),
        onInput,
        h.OnBlur(LeftCustomColor()),
      ]),
      h.input([
        h.Class("custom-color-well"),
        h.Type("color"),
        h.AriaLabel(`Pick ${token}`),
        h.Value(sixDigitHex(saved)),
        onInput,
      ]),
    ],
  );
};

const themeSection = <Message>(
  model: SettingsModel,
  h: HtmlBuilder<Message | SettingsMessage>,
): readonly (Html | null)[] => {
  const { appearance } = model.prefs;
  return [
    h.div(
      [h.Class("theme-grid"), h.Role("radiogroup"), h.AriaLabel("Theme")],
      ThemeId.literals.map((themeId) =>
        buttonView(
          h,
          {
            className: "theme-choice",
            onClick: choseTheme(appearance, themeId),
            attributes: radioAttributes(h, themeId, themeId === appearance.themeId),
          },
          [
            themePreviewView(
              h,
              themeId === "custom"
                ? (appearance.customColors ?? resolveThemeTokens(appearance))
                : THEME_PRESETS[themeId],
            ),
            h.span([h.Class("theme-choice-label")], [THEME_LABELS[themeId]]),
          ],
        ),
      ),
    ),
    appearance.themeId === "custom"
      ? h.div(
          [h.Class("custom-colors")],
          THEME_TOKEN_KEYS.map((token) => customColorView(model, token, h)),
        )
      : null,
  ];
};

export const settingsView = <Message>(
  model: SettingsModel,
  { club, signedIn, docked, onClose, accountSection }: SettingsViewContext<Message>,
  h: HtmlBuilder<Message | SettingsMessage>,
): Html => {
  const categories = categoriesFor(club !== null, signedIn);
  const category = (categories.find(({ id }) => id === model.category) ?? categories[0]).id;
  const { notes, reader } = model.prefs;

  const choice = <Value extends string>(
    label: string,
    value: Value,
    options: readonly { value: Value; label: string }[],
    onSelect: (value: Value) => UserPrefsPatch,
  ): Html =>
    h.section(
      [h.Class("settings-item")],
      [
        headingView(h, label),
        segmentsView<Value, Message | SettingsMessage>(h, {
          label,
          value,
          options,
          onSelect: (chosen) => ChangedPrefs({ patch: onSelect(chosen) }),
        }),
      ],
    );

  const toggle = (label: string, checked: boolean, patch: UserPrefsPatch): Html =>
    h.label(
      [h.Class("settings-item settings-item--switch")],
      [
        h.span([h.Class("settings-item-head")], [label]),
        h.input([
          h.Type("checkbox"),
          h.Role("switch"),
          h.Class("settings-switch"),
          h.Checked(checked),
          h.OnClick(ChangedPrefs({ patch })),
        ]),
      ],
    );

  const body = (): readonly (Html | null)[] => {
    switch (category) {
      case "account":
        return accountSection;
      case "you":
        return club === null ? [] : profileView(model, club, h);
      case "notes":
        return [
          toggle("Show profile pictures", notes.showAvatars, {
            notes: { showAvatars: !notes.showAvatars },
          }),
          toggle("Turn #words into tags", notes.hashtagsAddTags, {
            notes: { hashtagsAddTags: !notes.hashtagsAddTags },
          }),
          toggle("Show tags", notes.showHashtags, { notes: { showHashtags: !notes.showHashtags } }),
        ];
      case "reading":
        return [
          choice(
            "Page layout",
            reader.pdfPageLayout,
            [
              { value: "single", label: "Single page" },
              { value: "auto", label: "Two pages" },
            ],
            (pdfPageLayout) => ({ reader: { pdfPageLayout } }),
          ),
          toggle("Show progress bar", reader.showProgress, {
            reader: { showProgress: !reader.showProgress },
          }),
          choice(
            "Arrow keys scroll before turning",
            reader.smartArrows,
            [
              { value: "off", label: "Off" },
              { value: "smooth", label: "Smooth" },
              { value: "instant", label: "Instant" },
            ],
            (smartArrows) => ({ reader: { smartArrows } }),
          ),
          choice(
            "Open books where I left off",
            reader.readingPositionOpenPolicy,
            [
              { value: "prefer-sync", label: "On any device" },
              { value: "prefer-local", label: "On this device" },
            ],
            (readingPositionOpenPolicy) => ({ reader: { readingPositionOpenPolicy } }),
          ),
        ];
      case "theme":
        return themeSection(model, h);
    }
  };

  return modalView<Message | SettingsMessage>(
    {
      title: "Settings",
      className: "modal--panel",
      docked,
      tabs: modalTabsView<SettingsCategory, Message | SettingsMessage>(
        categories,
        category,
        (id) => ChoseSettingsCategory({ category: id }),
        h,
      ),
      onClose,
    },
    h,
    [h.div([h.Class("modal-body settings-body"), ...tabPanelAttributes(category, h)], body())],
  );
};

/** Asks in place of its buttons once there is something to confirm. */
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

  const action = (className: string | undefined, label: string, onClick: SettingsMessage): Html =>
    buttonView(h, { className, disabled: busy, onClick }, [label]);

  const question = (label: string, text: readonly Html[], actions: readonly Html[]): Html =>
    h.div(
      [h.Class("backup-question"), h.Role("group"), h.AriaLabel(label)],
      [...text, h.div([h.Class("delete-confirm-actions")], actions)],
    );

  if (preview !== null)
    return question(
      "Confirm restoring notes",
      [
        h.strong([], ["Replace all current notes? This cannot be undone."]),
        h.span(
          [],
          [
            `${preview.clubName} · ${counted(preview.notes, "note")} · ${counted(preview.images, "image")} · ${new Date(
              preview.createdAt,
            ).toLocaleString()}`,
          ],
        ),
      ],
      [
        action(undefined, "Cancel", CancelledBackupRestore()),
        action(
          "primary-button",
          model.backupBusy === "restore" ? "Restoring…" : "Replace notes",
          ConfirmedBackupRestore({ groupRef }),
        ),
      ],
    );
  if (prepared !== null)
    return question(
      "Confirm notes backup",
      [h.strong([], [`Notes backup, ${formatBytes(prepared.size)}`])],
      [
        action(undefined, "Cancel", CancelledBackupDownload()),
        action(
          "primary-button",
          model.backupBusy === "download" ? "Downloading…" : "Download",
          ConfirmedBackupDownload(),
        ),
      ],
    );
  return h.div(
    [h.Class("backup-actions")],
    [
      action(
        "text-button",
        model.backupBusy === "download" ? "Creating…" : "Back up notes",
        RequestedBackupDownload({ groupId, groupRef }),
      ),
      filePickerView(
        h,
        BACKUP_INPUT_ID,
        `${BOOKCLUB_ARCHIVE_EXTENSION},${BOOKCLUB_ARCHIVE_CONTENT_TYPE}`,
        (file) => SelectedBackupFile({ groupId, file }),
      ),
      action("text-button", "Restore", RequestedFilePicker({ inputId: BACKUP_INPUT_ID })),
    ],
  );
};
