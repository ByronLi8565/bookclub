// @vitest-environment jsdom

import { beforeAll, describe, expect, it } from "vitest";
import type { GroupSummary } from "../../shared/types/groups.ts";
import { closedHome } from "../../client/foldkit/home.ts";
import {
  AnonymousSession,
  AuthenticatedSession,
  Model,
  init,
  shellView,
  type Message,
} from "../../client/foldkit/application.ts";
import { Club } from "../../client/foldkit/routes.ts";
import { expectRecordedParity, renderFoldkit } from "./parity.ts";

const session = AuthenticatedSession({
  user: { id: "reader-1", email: "one@example.com", name: "Reader One" },
});

const club: GroupSummary = {
  groupId: "group-1",
  slug: "club-alpha",
  publicId: "public-1",
  displayName: "Club Alpha",
  ownerId: "reader-1",
  sources: ["source-1"],
  bookTitles: { "source-1": "The Book" },
  sourceMeta: {
    "source-1": {
      kind: "epub",
      contentType: "application/epub+zip",
      size: 1024,
      title: "The Book",
      author: "An Author",
      wordCount: 1000,
      addedBy: "reader-1",
    },
  },
  memberCount: 2,
};

const initial = init();
const signedIn: Model = { ...initial, session, groups: [club] };
const inClub: Model = {
  ...signedIn,
  route: Club({ groupRef: "club-alpha" }),
  currentGroup: club,
  membership: { isMember: true, role: "owner" },
  members: [
    { id: "reader-1", name: "Reader One", email: "one@example.com", role: "owner" },
    { id: "reader-2", name: "Reader Two", email: "two@example.com", role: "member" },
  ],
  notes: { ...initial.notes, peers: [{ id: "reader-2", name: "Reader Two", role: "member" }] },
  presence: { ...initial.presence, groupRef: "club-alpha-public-1" },
  invite: { ...initial.invite, to: { groupRef: "club-alpha-public-1" } },
};
const login = { ...initial, overlay: "login" } as const;
const pdfClub: GroupSummary = {
  ...club,
  groupId: "group-2",
  slug: "club-beta",
  publicId: "public-2",
  displayName: "Club Beta",
  sourceMeta: { "source-1": { ...club.sourceMeta["source-1"]!, kind: "pdf" } },
};
const reading: Model = {
  ...signedIn,
  groups: [club, pdfClub, { ...club, groupId: "group-3", sources: [] }],
  home: {
    ...closedHome,
    userId: "reader-1",
    places: [
      {
        kind: "pdf",
        groupId: "group-2",
        sourceId: "source-1",
        page: 13,
        scrollRatio: 0,
        zoom: 100,
        percentage: 0.03,
        updatedAt: "2026-08-22T12:00:00.000Z",
      },
    ],
    pictures: { "source-1": { dataUrl: "data:,", page: 13, background: "#fff" } },
  },
};
const firstBook: Model = {
  ...inClub,
  route: Club({ groupRef: "club-alpha-public1" }),
  currentGroup: { ...club, publicId: "public1", sources: [] },
};

const PAGE = ".foldkit-root";
const MODAL = ".modal-backdrop";

const render = async (model: Model, part: string): Promise<HTMLElement> => {
  const root = await renderFoldkit<Model, Message>({ Model, model, view: shellView });
  const found = root.querySelector<HTMLElement>(part);
  if (found === null) throw new Error(`nothing rendered at ${part}`);
  if (part === PAGE) return found;
  const holder = document.createElement("div");
  holder.appendChild(found);
  return holder;
};

describe("shell parity", () => {
  beforeAll(() => {
    // Where there are none, neither sign-in nor the account page offers a passkey.
    Object.assign(window, { PublicKeyCredential: () => {} });
  });

  it.each<readonly [string, string, Model]>([
    ["home-signed-out", PAGE, { ...initial, session: AnonymousSession() }],
    ["home-club-list", PAGE, signedIn],
    ["home-last-page", PAGE, reading],
    ["club-first-book", PAGE, firstBook],
    [
      "club-first-book-chosen",
      PAGE,
      {
        ...firstBook,
        upload: {
          ...initial.upload,
          status: "ready",
          file: new File(["book"], "book.pdf"),
          inspected: { title: "The Book", author: null, wordCount: 1, checks: [] },
        },
      },
    ],
    [
      "home-naming-a-club",
      PAGE,
      { ...signedIn, newClub: { name: "", pending: false, error: null } },
    ],
    ["login-email-step", MODAL, login],
    [
      "login-code-step",
      MODAL,
      { ...login, login: { ...login.login, step: "code", email: "reader@example.com" } },
    ],
    [
      "workspace-header",
      ".topbar",
      {
        ...inClub,
        notes: {
          ...inClub.notes,
          peers: [...inClub.notes.peers, { id: "reader-1", name: "Reader One", role: "member" }],
        },
      },
    ],
    ["presence-people", MODAL, { ...inClub, overlay: "presence" }],
    [
      "presence-books",
      MODAL,
      { ...inClub, overlay: "presence", presence: { ...inClub.presence, page: "books" } },
    ],
    ["settings-user", MODAL, { ...inClub, overlay: "settings" }],
    [
      "settings-reader",
      MODAL,
      { ...initial, settings: { ...initial.settings, category: "reading" }, overlay: "settings" },
    ],
    [
      "settings-account",
      MODAL,
      {
        ...signedIn,
        overlay: "settings",
        account: { ...initial.account, methods: { passkeys: [], hasPassword: false } },
      },
    ],
  ])("renders %s", async (name, part, model) => {
    expectRecordedParity(name, await render(model, part));
  });

  it("does not present a pending session or club request as an empty state", async () => {
    expect((await render(initial, PAGE)).textContent).toContain("LOADING");
    const clubs = await render({ ...signedIn, groups: [], groupsStatus: "loading" }, PAGE);
    expect(clubs.querySelector(".loading--home-clubs")).not.toBeNull();
  });
});
