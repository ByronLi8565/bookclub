// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import {
  Model as AppModel,
  accountSectionView,
  init as appInit,
  type Message as AppMessage,
} from "../../client/foldkit/application.ts";
import {
  SettingsModel,
  initialSettingsModel,
  settingsView,
  type SettingsMessage,
} from "../../client/foldkit/settings.ts";
import { expectRecordedParity, renderFoldkit } from "./parity.ts";

const Close = { _tag: "Close" } as const;

const book = {
  groupId: "group-1",
  slug: "club-alpha",
  publicId: "public-1",
  profile: { id: "reader-1", displayName: "Reader One" },
};

const renderSettings = (context: { book: typeof book | null; signedIn: boolean }) =>
  renderFoldkit<SettingsModel, typeof Close | SettingsMessage>({
    Model: SettingsModel,
    model: initialSettingsModel(),
    view: (model, h) => settingsView(model, { ...context, onClose: Close }, h),
  });

/** The account page is the shell's to pass in rather than the settings module's
 *  to own, so this is the host's composition under test. */
const renderAccount = (overrides: Partial<AppModel>) => {
  const [initial] = appInit();
  return renderFoldkit<AppModel, AppMessage>({
    Model: AppModel,
    model: { ...initial, ...overrides },
    view: (model, h) =>
      settingsView(
        model.settings,
        {
          book: null,
          signedIn: true,
          // SAFETY: the modal only ever hands this value back to the runtime
          // as the close Message, and this render's update ignores every message.
          onClose: Close as never,
          accountSection: accountSectionView(model, h),
        },
        h,
      ),
  });
};

describe("settings modal parity", () => {
  it("renders the user page", async () => {
    expectRecordedParity("settings-user", await renderSettings({ book, signedIn: true }));
  });

  it("renders the reader page", async () => {
    expectRecordedParity("settings-reader", await renderSettings({ book: null, signedIn: false }));
  });

  it("renders the account page", async () => {
    expectRecordedParity("settings-account", await renderAccount({ passkeysAvailable: true }));
  });

  it("shows account security loading instead of empty sign-in methods", async () => {
    const foldkit = await renderAccount({ accountSecurityStatus: "loading" });
    expect(foldkit.querySelector(".loading--settings-detail")).not.toBeNull();
    expect(foldkit.querySelector(".account-password-form")).toBeNull();
  });
});
