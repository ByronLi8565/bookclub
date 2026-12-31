// @vitest-environment jsdom

import { Effect, Schema } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_PRESETS, type ThemeId, serializeThemeConfig } from "../../shared/types/theme.ts";
import {
  DEFAULT_USER_PREFS,
  SetUserPrefsRequest,
  UserPrefs,
} from "../../shared/types/userPrefs.ts";
import {
  cachedUserPrefs,
  ChangedCustomThemeConfig,
  ChangedPrefs,
  LoadUserPrefs,
  PreviewedBackup,
  RequestedBackupDownload,
  SaveUserPrefs,
  SelectedBackupFile,
  SettingsModel,
  SubmittedCustomThemeConfig,
  backupControlsView,
  choseTheme,
  initialSettingsModel,
  isSettingsMessage,
  updateSettings,
  type SettingsGroupRef,
  type SettingsMessage,
} from "../../client/foldkit/settings.ts";
import { rememberSessionUser } from "../../client/foldkit/offlineCache.ts";
import { renderFoldkit } from "../parity/render.ts";

const reader = { id: "reader-1", email: "reader@example.com", name: "Reader" };
const second = { id: "reader-2", email: "second@example.com", name: "Second" };

/** The generated client resolves `fetch` once and holds it, so one stub that
 *  delegates to a swappable answer is what lets each test choose one. */
let respond: (request: Request) => Promise<Response>;
vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
  respond(new Request(new URL(url, "http://localhost"), init)),
);

let raised: string[] = [];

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
      const answer = await Effect.runPromise(command.effect);
      if (isSettingsMessage(answer)) current = await settle(current, answer);
      else raised.push(answer.title);
    }
  }
  return current;
};

/** What a reload and a return to the tab both do. */
const reload = async (model: SettingsModel) =>
  settle(model, await Effect.runPromise(LoadUserPrefs().effect));

type Arrows = "off" | "smooth" | "instant";
const smartArrows = (value: Arrows) => ({
  ...DEFAULT_USER_PREFS,
  reader: { ...DEFAULT_USER_PREFS.reader, smartArrows: value },
});
const chose = (value: Arrows) => ChangedPrefs({ patch: { reader: { smartArrows: value } } });

const server = { online: true, prefs: DEFAULT_USER_PREFS };

beforeEach(() => {
  localStorage.clear();
  raised = [];
  rememberSessionUser(reader);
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

describe("preferences shared through the account", () => {
  it("sends a change made offline once there is a connection", async () => {
    server.online = false;
    await settle(initialSettingsModel(), chose("off"));
    const stillOffline = await reload(initialSettingsModel());
    expect(stillOffline.prefs.reader.smartArrows).toBe("off");

    server.online = true;
    const online = await reload(stillOffline);
    expect(online.prefs.reader.smartArrows).toBe("off");
    expect(server.prefs.reader.smartArrows).toBe("off");

    // Nothing is left unsent, so another device is heard again.
    server.prefs = smartArrows("smooth");
    expect((await reload(online)).prefs.reader.smartArrows).toBe("smooth");
    expect(cachedUserPrefs().reader.smartArrows).toBe("smooth");
  });

  it("does not save one reader's offline change to the next reader's account", async () => {
    server.online = false;
    const first = await settle(initialSettingsModel(), chose("off"));

    server.online = true;
    server.prefs = smartArrows("smooth");
    rememberSessionUser(second);
    const next = await reload(first);
    expect(next.prefs.reader.smartArrows).toBe("smooth");
    expect(server.prefs.reader.smartArrows).toBe("smooth");

    rememberSessionUser(reader);
    await reload(next);
    expect(server.prefs.reader.smartArrows).toBe("off");
  });

  it.each([
    ["the reader changed something", () => settle(initialSettingsModel(), chose("off")), "off"],
    ["another reader signed in", () => rememberSessionUser(second), "smooth"],
  ] as const)("drops a copy that was in flight when %s", async (_, meanwhile, expected) => {
    localStorage.setItem("bookclub.userPrefs:v1", JSON.stringify(smartArrows("smooth")));
    const respondOnline = respond;
    const asked = new Promise<(response: Response) => void>((arrived) => {
      respond = () =>
        new Promise((resolve) => {
          arrived(resolve);
        });
    });
    const loading = reload(initialSettingsModel());
    const answer = await asked;
    respond = respondOnline;
    await meanwhile();
    answer(Response.json({ prefs: smartArrows("instant") }));
    await loading;
    expect(cachedUserPrefs().reader.smartArrows).toBe(expected);
  });

  describe("when changes come faster than the server answers", () => {
    const changing = (...values: readonly Arrows[]) =>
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
      await reload(initialSettingsModel());
      expect(server.prefs).toEqual(smartArrows("smooth"));
    });

    it("does not send a change still waiting once another reader has signed in", async () => {
      const saving = holdSaves();
      const saves = changing("off", "smooth");
      await saving.arrived();
      rememberSessionUser(second);
      await saving.release(saves);
      expect(server.prefs).toEqual(smartArrows("off"));
      expect(localStorage.getItem("bookclub.userPrefs.unsent.reader-1")).not.toBeNull();
    });
  });

  it("keeps the reader's own colors while a preset is showing", async () => {
    const mine = { ...THEME_PRESETS.dark, background: "#123456" };
    const choose = (model: SettingsModel, themeId: ThemeId) =>
      settle(model, choseTheme(model.prefs.appearance, themeId));

    const custom = await settle(
      await choose(initialSettingsModel(), "custom"),
      ChangedCustomThemeConfig({ value: serializeThemeConfig(mine) }),
      SubmittedCustomThemeConfig(),
    );
    const preset = await choose(custom, "sepia");
    expect(document.documentElement.style.getPropertyValue("--color-background")).toBe(
      THEME_PRESETS.sepia.background,
    );
    const back = await choose(preset, "custom");
    expect(back.prefs.appearance).toEqual({ themeId: "custom", customColors: mine });
    expect(back.customThemeDraft).toBe(serializeThemeConfig(mine));
  });
});

it("answers a backup file the browser cannot read with a notice", async () => {
  const file = new File(["zip"], "notes.bookclub");
  file.arrayBuffer = () => Promise.reject(new DOMException("gone", "NotReadableError"));
  const model = await settle(
    initialSettingsModel(),
    SelectedBackupFile({ groupId: "group-1", file }),
  );
  expect(raised).toEqual(["Invalid backup"]);
  expect(model.restorePreview).toBeNull();
});

it("offers a prepared backup and a previewed restore only in their own club", async () => {
  const here: SettingsGroupRef = { groupId: "group-1", slug: "here", publicId: "abc123" };
  const elsewhere: SettingsGroupRef = { groupId: "group-2", slug: "else", publicId: "def456" };
  const { groupId } = here;
  const controls = async (model: SettingsModel, group: SettingsGroupRef) =>
    (
      await renderFoldkit<SettingsModel, SettingsMessage>({
        Model: SettingsModel,
        model,
        view: (current, h) => backupControlsView(current, group, h),
      })
    ).textContent;

  respond = () => Promise.resolve(new Response("archive"));
  const prepared = await settle(
    initialSettingsModel(),
    RequestedBackupDownload({ groupId, groupRef: "here-abc123" }),
  );
  const nothing = await controls(initialSettingsModel(), here);
  expect(await controls(prepared, here)).not.toBe(nothing);
  expect(await controls(prepared, elsewhere)).toBe(nothing);

  const previewed = await settle(
    initialSettingsModel(),
    PreviewedBackup({
      groupId,
      file: new File(["zip"], "notes.bookclub"),
      clubName: "Here",
      notes: 3,
      images: 1,
      createdAt: "2026-08-15T00:00:00.000Z",
    }),
  );
  expect(await controls(previewed, here)).toContain("Restore exactly");
  expect(await controls(previewed, elsewhere)).toBe(nothing);
});

it("accepts preferences saved by an app from before the progress bar could be shown", () => {
  const { showProgress: _, ...older } = DEFAULT_USER_PREFS.reader;
  const saved = { ...DEFAULT_USER_PREFS, reader: older };
  expect(Schema.decodeUnknownSync(UserPrefs)(saved)).toEqual(DEFAULT_USER_PREFS);
});
