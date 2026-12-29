// @vitest-environment jsdom

import { Effect, Schema } from "effect";
import { Story } from "foldkit/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_PRESETS, serializeThemeConfig } from "../../shared/types/theme.ts";
import { DEFAULT_USER_PREFS, SetUserPrefsRequest } from "../../shared/types/userPrefs.ts";
import {
  ApplyTheme,
  RememberUserPrefs,
  ArmedBackupDownloadMessage,
  AVATAR_INPUT_ID,
  BACKUP_INPUT_ID,
  CancelledBackupRestore,
  cachedUserPrefs,
  ChangedCustomThemeConfig,
  ChangedDisplayName,
  ChoseAvatarPhoto,
  ChoseOpeningPosition,
  ChosePdfPageLayout,
  ChoseRestoreFile,
  ChoseSmartArrows,
  ChoseTheme,
  ConfirmedBackupDownload,
  ConfirmedBackupRestore,
  CompletedSettingsAction,
  FailedSettingsAction,
  LoadUserPrefs,
  LoadedUserPrefs,
  OpenSettingsFilePicker,
  OpenedSettings,
  PrepareGroupBackup,
  PreviewBackupArchive,
  PreviewedBackup,
  RequestedBackupDownload,
  RestoreGroupBackup,
  RestoredBackup,
  SaveClubProfile,
  SaveGroupBackupFile,
  SaveUserPrefs,
  SavedBackupDownload,
  SavedClubProfile,
  SelectedAvatarImage,
  SelectedBackupFile,
  SettingsModel,
  SubmittedCustomThemeConfig,
  SubmittedDisplayName,
  ToggledSettingsDropdown,
  ToggledShowAvatars,
  UploadAvatarImage,
  UploadedAvatar,
  backupControlsView,
  canSaveDisplayName,
  initialSettingsModel,
  restorePreviewSummary,
  updateSettings,
  type SettingsGroupRef,
  type SettingsMessage,
} from "../../client/foldkit/settings.ts";
import { rememberSessionUser } from "../../client/foldkit/offlineCache.ts";
import { renderFoldkit } from "../parity/render.ts";
import type { ClubProfile } from "../../shared/types/profiles.ts";

const profile: ClubProfile = { id: "reader-1", displayName: "Reader" };

const groupId = "group-1";

const groupRef = "parity-club-abc123";

const restorePreview = {
  groupId,
  clubName: "Parity Club",
  notes: 3,
  images: 1,
  createdAt: "2026-08-15T00:00:00.000Z",
};

/** The generated client resolves `fetch` once and holds it, so one stub that
 *  delegates to a swappable answer is what lets each test choose one. */
let respond: (request: Request) => Promise<Response> = () =>
  Promise.reject(new TypeError("Failed to fetch"));
vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
  respond(new Request(new URL(url, "http://localhost"), init)),
);

/** Runs a Message and everything it sets off, the way the runtime would. */
const settle = async (
  model: SettingsModel,
  ...messages: readonly SettingsMessage[]
): Promise<SettingsModel> => {
  let current = model;
  for (const message of messages) {
    const [next, commands] = updateSettings(current, message);
    current = next;
    for (const command of commands) {
      const effect: Effect.Effect<SettingsMessage> = command.effect;
      current = await settle(current, await Effect.runPromise(effect));
    }
  }
  return current;
};

describe("Foldkit settings stories", () => {
  it("opens on a hydrated prefs load and keeps a serializable Model", () => {
    Story.story(
      updateSettings,
      Story.given(initialSettingsModel()),
      Story.message(OpenedSettings()),
      Story.Command.expectExact(LoadUserPrefs({ revision: 0 })),
      Story.Command.resolve(
        LoadUserPrefs,
        LoadedUserPrefs({
          prefs: {
            reader: {
              smartArrows: "off",
              readingPositionOpenPolicy: "prefer-local",
              pdfPageLayout: "auto",
            },
            notes: { showAvatars: false, hashtagsAddTags: true, showHashtags: false },
            appearance: { themeId: "default" },
          },
          revision: 0,
        }),
      ),
      Story.Command.resolve(ApplyTheme, CompletedSettingsAction()),
      Story.Command.resolve(RememberUserPrefs, CompletedSettingsAction()),
      Story.model((model) => {
        expect(model.prefs.reader.smartArrows).toBe("off");
        expect(Schema.decodeUnknownSync(SettingsModel)(JSON.parse(JSON.stringify(model)))).toEqual(
          model,
        );
      }),
    );
  });

  it("writes one pref per control and syncs each change on its own", () => {
    Story.story(
      updateSettings,
      Story.given(initialSettingsModel()),
      Story.message(ToggledSettingsDropdown({ dropdown: "smartArrows" })),
      Story.model((model) => expect(model.openDropdown).toBe("smartArrows")),
      Story.message(ChoseSmartArrows({ value: "smooth" })),
      Story.model((model) => {
        // Choosing closes the menu, exactly as the React dropdown does.
        expect(model.openDropdown).toBeNull();
        expect(model.prefs.reader.smartArrows).toBe("smooth");
      }),
      Story.Command.resolve(SaveUserPrefs, CompletedSettingsAction()),
      Story.message(ChoseOpeningPosition({ value: "prefer-local" })),
      Story.Command.resolve(SaveUserPrefs, CompletedSettingsAction()),
      Story.message(ChosePdfPageLayout({ value: "auto" })),
      Story.Command.resolve(SaveUserPrefs, CompletedSettingsAction()),
      Story.message(ToggledShowAvatars({ value: false })),
      Story.Command.resolve(SaveUserPrefs, CompletedSettingsAction()),
      Story.model((model) => {
        // Every sibling field survives its neighbours being written.
        expect(model.prefs.reader).toEqual({
          smartArrows: "smooth",
          readingPositionOpenPolicy: "prefer-local",
          pdfPageLayout: "auto",
        });
        expect(model.prefs.notes).toEqual({
          showAvatars: false,
          hashtagsAddTags: true,
          showHashtags: true,
        });
      }),
    );
  });

  it("saves a nickname, then goes back to following the club profile", () => {
    Story.story(
      updateSettings,
      Story.given(initialSettingsModel()),
      Story.message(ChangedDisplayName({ value: "  Nick  " })),
      Story.model((model) => expect(model.displayName).toBe("  Nick  ")),
      Story.message(SubmittedDisplayName({ groupId, displayName: "  Nick  " })),
      Story.Command.expectExact(SaveClubProfile({ groupId, displayName: "Nick" })),
      Story.model((model) => expect(model.savingName).toBe(true)),
      Story.Command.resolve(
        SaveClubProfile,
        SavedClubProfile({ profile: { ...profile, displayName: "Nick" } }),
      ),
      Story.model((model) => {
        expect(model.savingName).toBe(false);
        expect(model.displayName).toBeNull();
        expect(model.notice).toEqual({
          title: "Name updated",
          body: "You'll appear as Nick in this club.",
          tone: "info",
        });
      }),
    );
  });

  it("keeps a name typed while the last one was still saving", () => {
    const typing = { ...initialSettingsModel(), displayName: "Nicholas", savingName: true };
    const [saved] = updateSettings(
      typing,
      SavedClubProfile({ profile: { ...profile, displayName: "Nick" } }),
    );
    expect(saved.displayName).toBe("Nicholas");
  });

  it("carries the avatar file in the Message and never in the Model", () => {
    const file = new File(["png"], "face.png", { type: "image/png" });

    Story.story(
      updateSettings,
      Story.given(initialSettingsModel()),
      Story.message(ChoseAvatarPhoto()),
      Story.Command.expectExact(OpenSettingsFilePicker({ inputId: AVATAR_INPUT_ID })),
      Story.Command.resolve(OpenSettingsFilePicker, CompletedSettingsAction()),
      Story.message(SelectedAvatarImage({ file })),
      Story.Command.expectExact(UploadAvatarImage),
      Story.model((model) => {
        expect(model.uploadingAvatar).toBe(true);
        expect(JSON.stringify(model)).not.toContain("face.png");
      }),
      Story.Command.resolve(UploadAvatarImage, UploadedAvatar({ imageId: "image-1" })),
      Story.model((model) => {
        expect(model.uploadingAvatar).toBe(false);
        expect(model.notice?.title).toBe("Photo updated");
      }),
    );
  });

  it("arms a backup download before it saves anything", () => {
    Story.story(
      updateSettings,
      Story.given(initialSettingsModel()),
      Story.message(RequestedBackupDownload({ groupId, groupRef })),
      Story.Command.expectExact(PrepareGroupBackup({ groupId, groupRef })),
      Story.model((model) => expect(model.backupBusy).toBe("download")),
      Story.Command.resolve(
        PrepareGroupBackup,
        ArmedBackupDownloadMessage({ groupId, name: "notes.bookclub", size: 1536 }),
      ),
      Story.model((model) => {
        expect(model.backupBusy).toBeNull();
        expect(model.armedDownload).toEqual({ groupId, name: "notes.bookclub", size: 1536 });
      }),
      Story.message(ConfirmedBackupDownload({ groupId })),
      Story.Command.expectExact(SaveGroupBackupFile({ groupId })),
      Story.Command.resolve(SaveGroupBackupFile, SavedBackupDownload({ name: "notes.bookclub" })),
      Story.model((model) => {
        expect(model.armedDownload).toBeNull();
        expect(model.notice?.title).toBe("Backup created");
      }),
    );
  });

  it("previews a restore against the club before it replaces anything", () => {
    const file = new File(["zip"], "notes.bookclub");

    Story.story(
      updateSettings,
      Story.given(initialSettingsModel()),
      Story.message(ChoseRestoreFile()),
      Story.Command.expectExact(OpenSettingsFilePicker({ inputId: BACKUP_INPUT_ID })),
      Story.Command.resolve(OpenSettingsFilePicker, CompletedSettingsAction()),
      Story.message(SelectedBackupFile({ groupId, file })),
      Story.Command.expectExact(PreviewBackupArchive),
      Story.Command.resolve(PreviewBackupArchive, PreviewedBackup(restorePreview)),
      Story.model((model) => expect(model.restorePreview?.notes).toBe(3)),
      Story.message(ConfirmedBackupRestore({ groupId, groupRef })),
      Story.Command.expectExact(RestoreGroupBackup({ groupId, groupRef })),
      Story.Command.resolve(RestoreGroupBackup, RestoredBackup({ notes: 3, images: 1 })),
      Story.model((model) => {
        expect(model.restorePreview).toBeNull();
        expect(model.notice).toEqual({
          title: "Notes restored",
          body: "Restored 3 notes and 1 image.",
          tone: "info",
        });
      }),
    );
  });

  it("lets a failed restore be tried again, and says why", () => {
    Story.story(
      updateSettings,
      Story.given({ ...initialSettingsModel(), backupBusy: "restore", restorePreview }),
      Story.message(
        FailedSettingsAction({
          action: "backup",
          title: "Restore failed",
          body: "No notes were replaced.",
        }),
      ),
      Story.model((model) => {
        expect(model.backupBusy).toBeNull();
        expect(model.notice).toEqual({
          title: "Restore failed",
          body: "No notes were replaced.",
          tone: "error",
        });
      }),
      Story.message(CancelledBackupRestore()),
      Story.model((model) => expect(model.restorePreview).toBeNull()),
    );
  });

  it.each([
    ["a name", SavedClubProfile({ profile }), { savingName: false }],
    ["a photo", UploadedAvatar({ imageId: "image-1" }), { uploadingAvatar: false }],
    ["a backup", SavedBackupDownload({ name: "notes.bookclub" }), { backupBusy: null }],
    ["a restore", RestoredBackup({ notes: 3, images: 1 }), { backupBusy: null }],
    [
      "a refused name",
      FailedSettingsAction({ action: "name", title: "Name update failed", body: "" }),
      { savingName: false },
    ],
    [
      "a refused photo",
      FailedSettingsAction({ action: "avatar", title: "Photo upload failed", body: "" }),
      { uploadingAvatar: false },
    ],
    [
      "a refused restore",
      FailedSettingsAction({ action: "backup", title: "Restore failed", body: "" }),
      { backupBusy: null },
    ],
    [
      "an invalid backup file",
      FailedSettingsAction({ action: "preview", title: "Invalid backup", body: "" }),
      {},
    ],
  ])("lets %s settle without ending the work beside it", (_, message, settled) => {
    const busy = { savingName: true, uploadingAvatar: true, backupBusy: "restore" as const };
    const [model] = updateSettings({ ...initialSettingsModel(), ...busy }, message);
    expect(model).toMatchObject({ ...busy, ...settled });
  });

  it("keeps showing the work still running when settings are opened over it", () => {
    const busy = { savingName: true, uploadingAvatar: true, backupBusy: "restore" as const };
    const [model] = updateSettings({ ...initialSettingsModel(), ...busy }, OpenedSettings());
    expect(model).toEqual({ ...initialSettingsModel(), ...busy });
  });

  it("answers a backup file the browser cannot read with a notice", async () => {
    const file = new File(["zip"], "notes.bookclub");
    file.arrayBuffer = () => Promise.reject(new DOMException("gone", "NotReadableError"));

    const model = await settle(initialSettingsModel(), SelectedBackupFile({ groupId, file }));

    expect(model.notice).toMatchObject({ title: "Invalid backup", tone: "error" });
    expect(model.restorePreview).toBeNull();
  });

  it("drops a server copy that was asked for before the reader's own change", () => {
    const stale = {
      ...DEFAULT_USER_PREFS,
      reader: { ...DEFAULT_USER_PREFS.reader, smartArrows: "instant" as const },
    };

    const [opened, loadCommands] = updateSettings(initialSettingsModel(), OpenedSettings());
    expect(loadCommands.map((command) => command.name)).toEqual([LoadUserPrefs.name]);
    const [toggled] = updateSettings(opened, ChoseSmartArrows({ value: "off" }));
    // The load went out before the toggle, so its answer predates it: nothing is
    // painted or written down from it.
    const [answered, commands] = updateSettings(
      toggled,
      LoadedUserPrefs({ prefs: stale, revision: 0 }),
    );
    expect(answered.prefs.reader.smartArrows).toBe("off");
    expect(commands).toEqual([]);
  });

  it("offers to save a nickname only once it really changed", () => {
    const initial = initialSettingsModel();
    expect(canSaveDisplayName(initial, profile)).toBe(false);
    expect(canSaveDisplayName({ ...initial, displayName: " Reader " }, profile)).toBe(false);
    expect(canSaveDisplayName({ ...initial, displayName: "   " }, profile)).toBe(false);
    expect(canSaveDisplayName({ ...initial, displayName: "Nick" }, profile)).toBe(true);
    // A save already in flight is not offered again.
    expect(canSaveDisplayName({ ...initial, displayName: "Nick", savingName: true }, profile)).toBe(
      false,
    );
  });

  it("counts what a restore would bring back in words that agree with the numbers", () => {
    expect(restorePreviewSummary(restorePreview)).toContain("Parity Club · 3 notes · 1 image · ");
    expect(restorePreviewSummary({ ...restorePreview, notes: 1, images: 0 })).toContain(
      "Parity Club · 1 note · 0 images · ",
    );
  });
});

describe("preferences outlive the round trip that shares them", () => {
  beforeEach(() => localStorage.clear());

  it("starts from the reader's own settings rather than the defaults", () => {
    // React wrote this key, so a reader who set a preference before the cutover
    // still has it afterwards — and has it on the first paint, with no
    // connection, instead of watching the page flip when /me/prefs answers.
    localStorage.setItem(
      "bookclub.userPrefs:v1",
      JSON.stringify({ reader: { pdfPageLayout: "auto" } }),
    );
    expect(cachedUserPrefs().reader.pdfPageLayout).toBe("auto");
    expect(initialSettingsModel().prefs.reader.pdfPageLayout).toBe("auto");
  });
});

describe("preferences shared through the account", () => {
  const server = { online: true, prefs: DEFAULT_USER_PREFS };

  beforeEach(() => {
    localStorage.clear();
    rememberSessionUser({ id: "reader-1", email: "reader@example.com", name: "Reader" });
    server.online = true;
    server.prefs = DEFAULT_USER_PREFS;
    respond = async (request) => {
      if (!server.online) throw new TypeError("Failed to fetch");
      if (request.method !== "GET") {
        server.prefs = Schema.decodeUnknownSync(SetUserPrefsRequest)(await request.json()).prefs;
      }
      return Response.json({ prefs: server.prefs });
    };
  });

  const smartArrows = (value: "off" | "smooth" | "instant") => ({
    ...DEFAULT_USER_PREFS,
    reader: { ...DEFAULT_USER_PREFS.reader, smartArrows: value },
  });

  it.each([
    ["settings are opened again", (model: SettingsModel) => model],
    ["the app starts again", () => initialSettingsModel()],
  ])("sends a change made offline once %s", async (_, resume) => {
    server.online = false;
    const offline = await settle(initialSettingsModel(), ChoseSmartArrows({ value: "off" }));
    const stillOffline = await settle(resume(offline), OpenedSettings());
    expect(stillOffline.prefs.reader.smartArrows).toBe("off");

    server.online = true;
    const online = await settle(resume(stillOffline), OpenedSettings());
    expect(online.prefs.reader.smartArrows).toBe("off");
    expect(cachedUserPrefs().reader.smartArrows).toBe("off");
    expect(server.prefs.reader.smartArrows).toBe("off");

    // Nothing is left unsent, so another device is heard again.
    server.prefs = smartArrows("smooth");
    const later = await settle(online, OpenedSettings());
    expect(later.prefs.reader.smartArrows).toBe("smooth");
    expect(cachedUserPrefs().reader.smartArrows).toBe("smooth");
  });

  it("does not save one reader's offline change to the next reader's account", async () => {
    server.online = false;
    const first = await settle(initialSettingsModel(), ChoseSmartArrows({ value: "off" }));

    server.online = true;
    server.prefs = smartArrows("smooth");
    rememberSessionUser({ id: "reader-2", email: "second@example.com", name: "Second" });
    const second = await settle(first, OpenedSettings());
    expect(second.prefs.reader.smartArrows).toBe("smooth");
    expect(server.prefs.reader.smartArrows).toBe("smooth");

    rememberSessionUser({ id: "reader-1", email: "reader@example.com", name: "Reader" });
    await settle(second, OpenedSettings());
    expect(server.prefs.reader.smartArrows).toBe("off");
  });

  describe("when changes come faster than the server answers", () => {
    const changing = (...values: readonly ("off" | "smooth" | "instant")[]) =>
      Promise.all(
        values.map((value) =>
          Effect.runPromise(SaveUserPrefs({ prefs: smartArrows(value) }).effect),
        ),
      );

    /** Holds every save until released, and releases the newest it has first. */
    const holdSaves = (refused: readonly string[] = []) => {
      const held: (() => void)[] = [];
      respond = async (request) => {
        const { prefs } = Schema.decodeUnknownSync(SetUserPrefsRequest)(await request.json());
        await new Promise<void>((release) => {
          held.push(release);
        });
        if (refused.includes(prefs.reader.smartArrows)) return new Response(null, { status: 500 });
        server.prefs = prefs;
        return Response.json({ prefs });
      };
      return {
        arrived: () => vi.waitFor(() => expect(held).not.toEqual([])),
        release: async (saves: Promise<unknown>) => {
          const releasing = setInterval(() => held.pop()?.(), 20);
          await saves.finally(() => clearInterval(releasing));
        },
      };
    };

    it("leaves the server with the last one", async () => {
      await holdSaves().release(changing("off", "instant", "smooth"));
      expect(server.prefs).toEqual(smartArrows("smooth"));
      expect(localStorage.getItem("bookclub.userPrefs.unsent.reader-1")).toBeNull();
    });

    it("sends a change this device has no room to remember", async () => {
      const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("full", "QuotaExceededError");
      });
      await holdSaves().release(changing("instant"));
      full.mockRestore();
      expect(server.prefs).toEqual(smartArrows("instant"));
    });

    it("still sends a later change the server refused after taking the earlier one", async () => {
      const respondOnline = respond;
      await holdSaves(["smooth"]).release(changing("off", "smooth"));
      expect(server.prefs).toEqual(smartArrows("off"));

      respond = respondOnline;
      await settle(initialSettingsModel(), OpenedSettings());
      expect(server.prefs).toEqual(smartArrows("smooth"));
    });

    it("does not send a change still waiting once another reader has signed in", async () => {
      const saving = holdSaves();
      const saves = changing("off", "smooth");
      await saving.arrived();
      rememberSessionUser({ id: "reader-2", email: "second@example.com", name: "Second" });
      await saving.release(saves);
      expect(server.prefs).toEqual(smartArrows("off"));
      expect(localStorage.getItem("bookclub.userPrefs.unsent.reader-1")).not.toBeNull();
    });
  });

  it("keeps the reader's own colors while a preset is showing", async () => {
    const mine = { ...THEME_PRESETS.dark, background: "#123456" };
    const preset = await settle(
      initialSettingsModel(),
      ChoseTheme({ themeId: "custom" }),
      ChangedCustomThemeConfig({ value: serializeThemeConfig(mine) }),
      SubmittedCustomThemeConfig(),
      ChoseTheme({ themeId: "sepia" }),
    );
    expect(document.documentElement.style.getPropertyValue("--color-background")).toBe(
      THEME_PRESETS.sepia.background,
    );

    const back = await settle(preset, ChoseTheme({ themeId: "custom" }));
    expect(back.prefs.appearance).toEqual({ themeId: "custom", customColors: mine });
    expect(back.customThemeDraft).toBe(serializeThemeConfig(mine));

    await settle(back, ChoseTheme({ themeId: "sepia" }));
    const reloaded = await settle(initialSettingsModel(), ChoseTheme({ themeId: "custom" }));
    expect(reloaded.prefs.appearance.customColors).toEqual(mine);

    await settle(reloaded, ChoseTheme({ themeId: "sepia" }));
    localStorage.removeItem("bookclub.userPrefs:v1");
    const elsewhere = await settle(
      initialSettingsModel(),
      OpenedSettings(),
      ChoseTheme({ themeId: "custom" }),
    );
    expect(elsewhere.prefs.appearance.customColors).toEqual(mine);
  });

  it("starts a first customization from the preset that is showing", async () => {
    const custom = await settle(
      initialSettingsModel(),
      ChoseTheme({ themeId: "sepia" }),
      ChoseTheme({ themeId: "custom" }),
    );
    expect(custom.prefs.appearance.customColors).toEqual(THEME_PRESETS.sepia);
  });

  it.each([
    ["the theme changes", ChoseTheme({ themeId: "dark" })],
    ["the account's copy arrives", LoadedUserPrefs({ prefs: DEFAULT_USER_PREFS, revision: 2 })],
  ])("drops the errors of a config that is no longer in the field when %s", async (_, message) => {
    const mistyped = await settle(
      initialSettingsModel(),
      ChoseTheme({ themeId: "custom" }),
      ChangedCustomThemeConfig({ value: "foo: #fff" }),
      SubmittedCustomThemeConfig(),
    );
    expect(mistyped.customThemeErrors).toEqual(['Unknown color name "foo"']);

    expect((await settle(mistyped, message)).customThemeErrors).toEqual([]);
  });
});

describe("a backup belongs to the club it was armed in", () => {
  const here: SettingsGroupRef = { groupId: "group-1", slug: "here", publicId: "abc123" };
  const elsewhere: SettingsGroupRef = { groupId: "group-2", slug: "else", publicId: "def456" };

  const controls = (model: SettingsModel, group: SettingsGroupRef) =>
    renderFoldkit<SettingsModel, SettingsMessage>({
      Model: SettingsModel,
      model,
      view: (current, h) => backupControlsView(current, group, h),
    });
  const enabledButtons = (tree: HTMLElement) =>
    [...tree.querySelectorAll<HTMLButtonElement>("button:enabled")].map(
      (button) => button.textContent,
    );

  it("offers a prepared download only there, and saves it only from there", async () => {
    respond = () => Promise.resolve(new Response("archive"));
    const armed = await settle(
      initialSettingsModel(),
      RequestedBackupDownload({ groupId: here.groupId, groupRef }),
    );

    expect((await controls(armed, here)).querySelector("dialog")).not.toBeNull();
    const other = await controls(armed, elsewhere);
    expect(other.querySelector("dialog")).toBeNull();
    expect(enabledButtons(other)).toEqual(["Backup notes", "Restore notes"]);

    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      function (this: HTMLAnchorElement) {
        saved.push(this.download);
      },
    );
    Object.assign(URL, { createObjectURL: () => "blob:backup", revokeObjectURL: () => {} });
    const refused = await settle(armed, ConfirmedBackupDownload({ groupId: elsewhere.groupId }));
    expect(refused.notice?.tone).toBe("error");
    expect(saved).toEqual([]);

    await settle(armed, ConfirmedBackupDownload({ groupId: here.groupId }));
    expect(saved).toEqual(["notes.bookclub"]);
  });

  it("offers a previewed restore only there", async () => {
    const [previewed] = updateSettings(
      initialSettingsModel(),
      PreviewedBackup({ ...restorePreview, groupId: here.groupId }),
    );

    expect((await controls(previewed, here)).textContent).toContain("Restore exactly");
    expect((await controls(previewed, elsewhere)).textContent).not.toContain("Restore exactly");
  });
});
