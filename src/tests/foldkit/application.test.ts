// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { LoadedSignInMethods, isAccountMessage } from "../../client/foldkit/account.ts";
import {
  ChangedNewClubName,
  ClosedOverlay,
  CreateGroup,
  CreatedGroup,
  FailedCreateGroup,
  FailedGroup,
  FailedJoin,
  JoinedGroup,
  LoadGroup,
  LoadedGroup,
  LoadedGroups,
  type Model,
  Navigated,
  OpenedOverlay,
  RememberSelectedSource,
  RenamedBook,
  RenamedGroup,
  SaveParsedBookTitle,
  SavedParsedBookTitle,
  SelectedBook,
  SessionExpired,
  StartedCreatingClub,
  SubmittedNewClub,
  initFromUrl,
  update,
} from "../../client/foldkit/application.ts";
import {
  ChangedLoginField,
  ChoseLoginStep,
  DismissedLogin,
  FailedLogin,
  LoadSession,
  LoadedSession,
  NoSession,
  SentLoginCode,
  SignOut,
  SignedOut,
  SubmitLogin,
  SubmittedLogin,
} from "../../client/foldkit/login.ts";
import { OpenedEpub } from "../../client/foldkit/mounts/epub.ts";
import { NotesMessage } from "../../client/foldkit/notes.ts";
import {
  ChangedMemberRole,
  DeletedBook,
  SavedBookMetadata,
} from "../../client/foldkit/presence.ts";
import {
  JumpedToHighlight,
  ReaderMessage,
  RestoredReaderBookmarks,
} from "../../client/foldkit/reader.ts";
import { Club, Home } from "../../client/foldkit/routes.ts";
import { OpenedSettings, SavedClubProfile, UploadedAvatar } from "../../client/foldkit/settings.ts";
import { LoadedPagePicture, LoadedPlaces, closedHome } from "../../client/foldkit/home.ts";
import { SelectedBookFile, UploadedBook } from "../../client/foldkit/upload.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";
import {
  answers,
  clubWith,
  commandNames,
  initial,
  reader,
  respondWith,
  run,
  urlOf,
} from "../fixtures/application.ts";

const club = clubWith({ "source-1": "epub", "source-2": "epub" });
const groupRef = "club-alpha";
const loaded = LoadedGroup({
  groupRef,
  group: club,
  membership: { isMember: true, role: "owner" },
  members: [{ id: reader.id, name: "Reader", email: reader.email, role: "owner" }],
  lastSourceId: null,
});
const asVisitor = LoadedGroup({
  ...loaded,
  membership: { isMember: false, role: null },
  members: [],
});

const after = (model: Model, ...messages: readonly Parameters<typeof update>[1][]): Model =>
  messages.reduce((current, message) => update(current, message)[0], model);

const signedIn = after(initial, LoadedSession({ user: reader }));
/** A signed-in member with the club's first book open. */
const inClub = after(signedIn, Navigated({ route: Club({ groupRef }) }), loaded);

it("gives every reader and notes message exactly one owner", () => {
  const tags = (union: typeof ReaderMessage | typeof NotesMessage) =>
    union.members.map((member) => member.fields._tag.schema.literal);
  const notes = new Set<string>(tags(NotesMessage));
  expect(tags(ReaderMessage).filter((tag) => notes.has(tag))).toEqual([]);
});

describe("signing in", () => {
  it("asks for a mailed code, and starts over afterwards", () => {
    const [mailing, commands] = update(
      after(inClub, SessionExpired(), ChangedLoginField({ field: "email", value: reader.email })),
      SubmittedLogin({ passkey: false }),
    );
    expect(commands).toMatchObject([{ name: "SubmitLogin", args: { step: "email" } }]);
    const coded = after(
      mailing,
      SentLoginCode(),
      ChangedLoginField({ field: "code", value: "123456" }),
    );
    expect(update(coded, SubmittedLogin({ passkey: false }))[1]).toMatchObject([
      { args: { step: "code", email: reader.email, code: "123456" } },
    ]);

    const done = after(coded, LoadedSession({ user: reader }));
    expect([done.overlay, done.login.step]).toEqual(["login", "done"]);
    expect(after(done, DismissedLogin())).toMatchObject({
      overlay: null,
      login: { step: "email", email: "", code: "" },
    });
  });

  it("asks for an email before a passkey, whose reader the server cannot look up without one", () => {
    const [asked, commands] = update(initial, SubmittedLogin({ passkey: true }));
    expect(asked.login.busy).toBe(false);
    expect(commands).toMatchObject([{ name: "FocusLoginField", args: { field: "email" } }]);
  });

  it("drops a password typed before choosing a code instead", () => {
    const typed = after(
      initial,
      ChoseLoginStep({ step: "password" }),
      ChangedLoginField({ field: "email", value: reader.email }),
      ChangedLoginField({ field: "password", value: "secret" }),
      ChoseLoginStep({ step: "email" }),
    );
    expect(typed.login).toMatchObject({ step: "email", email: reader.email, password: "" });
  });

  it("verifies a mailed code, and names a refusal by the server's own code", async () => {
    const form = { email: reader.email, password: "", code: "123456", passkey: false };
    let asked = "";
    respondWith((path) => {
      asked = path;
      return Promise.resolve(
        Response.json({ _tag: "BadRequest", error: "bad_code" }, { status: 400 }),
      );
    });
    expect(await run(SubmitLogin({ ...form, step: "code" }))).toEqual(
      FailedLogin({ error: "bad_code" }),
    );
    expect(asked).toBe("/auth/verify");
    expect(after(initial, FailedLogin({ error: "bad_code" })).login.error).toBe(
      "Wrong code. Try again.",
    );
  });

  it("does not let a session check that was already in flight undo a sign-out", async () => {
    const asked = new Promise<(response: Response) => void>((arrived) => {
      respondWith(
        () =>
          new Promise((resolve) => {
            arrived(resolve);
          }),
      );
    });
    const checking = run(LoadSession());
    const answer = await asked;

    respondWith(() => Promise.resolve(new Response(null, { status: 204 })));
    expect(await run(SignOut())).toEqual(SignedOut());
    answer(Response.json({ user: reader }));

    expect(await checking).toEqual(NoSession());
    expect(localStorage.getItem("bookclub.session.user")).toBeNull();
  });

  it("ignores sign-in methods that belong to an earlier reader", () => {
    const late = (hasPassword: boolean) =>
      LoadedSignInMethods({
        userId: "reader-2",
        methods: hasPassword ? { passkeys: [], hasPassword } : null,
      });
    expect(isAccountMessage(late(true))).toBe(true);
    expect(update(signedIn, late(true))).toEqual([signedIn, []]);
    expect(update(signedIn, late(false))).toEqual([signedIn, []]);
  });

  it("goes back to an upload that the session expired under, and leaves it open", () => {
    const resumed = after(
      inClub,
      OpenedOverlay({ overlay: "upload" }),
      SessionExpired(),
      LoadedSession({ user: reader }),
      DismissedLogin(),
    );
    expect(resumed.overlay).toBe("upload");
    expect(after(resumed, DismissedLogin()).overlay).toBe("upload");
  });
});

describe("signing in on a club's own page", () => {
  const visiting = (href: string): Model => after(initFromUrl(urlOf(href))[0], NoSession());

  it("tells a signed-out visitor's refusal apart from being offline", async () => {
    answers(401, { _tag: "Unauthenticated", error: "unauthenticated" });
    const refusal = FailedGroup({ groupRef, reason: "signedout" });
    expect(await run(LoadGroup({ groupRef }))).toEqual(refusal);

    const back = after(visiting(`/clubs/${groupRef}`), LoadedSession({ user: reader }));
    expect(after(back, refusal), "a request sent before signing in").toEqual(back);
  });

  it("asks for the club again and redeems the invite the link carried", () => {
    const refused = after(
      visiting(`/clubs/${groupRef}?invite=token-1`),
      FailedGroup({ groupRef, reason: "signedout" }),
    );
    const [back, reloads] = update(refused, LoadedSession({ user: reader }));
    expect(back.clubError).toBeNull();
    expect(commandNames(reloads)).toContain("LoadGroup");
    const [joining, joins] = update(back, asVisitor);
    expect(joins).toMatchObject([{ name: "JoinGroup", args: { groupRef, token: "token-1" } }]);
    // The token is spent, so the address bar stops offering it.
    expect(update(joining, JoinedGroup({ group: club }))[1]).toContainEqual(
      expect.objectContaining({ args: { href: `/clubs/${groupRef}`, by: "replace" } }),
    );
  });

  it("shows the club as closed, not loading forever, when the invite is refused", () => {
    const joining = after(
      visiting(`/clubs/${groupRef}?invite=spent`),
      LoadedSession({ user: reader }),
      asVisitor,
    );
    const [refused, commands] = update(joining, FailedJoin({ groupRef }));
    expect(commandNames(commands)).toEqual(["RaiseToast", "LoadGroup"]);

    const [closed, afterwards] = update(refused, asVisitor);
    expect(closed.currentGroup).toEqual(club);
    expect(commandNames(afterwards)).not.toContain("JoinGroup");
  });
});

it("creates one club at a time, and lets a refused name be corrected", () => {
  const named = after(
    signedIn,
    StartedCreatingClub(),
    ChangedNewClubName({ name: "x".repeat(200) }),
  );
  const [pending, commands] = update(named, SubmittedNewClub());
  expect(commandNames(commands)).toEqual([CreateGroup.name]);
  expect(update(pending, SubmittedNewClub())[1]).toEqual([]);

  const refused = after(pending, FailedCreateGroup({ error: "too_long" }));
  expect(refused.newClub).toEqual({
    name: "x".repeat(200),
    pending: false,
    error: "That name is too long! 100 characters max.",
  });
  expect(commandNames(update(refused, SubmittedNewClub())[1])).toEqual([CreateGroup.name]);
  expect(after(refused, CreatedGroup({ group: club })).newClub).toBeNull();
});

describe("which book a club opens on", () => {
  const opening = (route: { book?: string }, lastSourceId: string | null) =>
    update(
      after(signedIn, Navigated({ route: Club({ groupRef, ...route }) })),
      LoadedGroup({ ...loaded, lastSourceId }),
    );

  it("prefers a deep link, then the book this device last had open", () => {
    const [linked, commands] = opening({ book: "source-2" }, "source-1");
    expect(linked.reader?.sourceId).toBe("source-2");
    expect(commandNames(commands)).toEqual(
      expect.arrayContaining([RememberSelectedSource.name, "Navigate"]),
    );
    expect(opening({}, "source-2")[0].reader?.sourceId).toBe("source-2");
    expect(opening({}, "deleted-book")[0].reader?.sourceId).toBe("source-1");
  });

  it("keeps the reader's place when the open book is chosen again after a rename", () => {
    const reading = {
      ...inClub,
      reader: inClub.reader && { ...inClub.reader, loading: false, page: 7 },
    };
    const renamed = { ...club, slug: "the-whale", displayName: "The Whale" };
    const chosen = after(
      reading,
      RenamedGroup({ group: renamed }),
      SelectedBook({ sourceId: "source-1" }),
    );
    expect(chosen.reader).toMatchObject({ loading: false, page: 7 });
  });
});

describe("private reader state", () => {
  const bookmarks = RestoredReaderBookmarks({
    userId: reader.id,
    groupId: club.groupId,
    sourceId: "source-1",
    bookmarks: [
      {
        groupId: club.groupId,
        sourceId: "source-1",
        color: "red",
        position: { kind: "pdf", page: 5, scrollRatio: 0, zoom: 100, percentage: 0.4 },
        updatedAt: "2026-08-22T12:00:00.000Z",
        deletedAt: null,
      },
    ],
  });

  it("goes with the reader who signs out, and a late answer does not bring it back", () => {
    const bookmarked = after(inClub, bookmarks);
    expect(bookmarked.reader?.bookmarks).toHaveLength(1);
    const signedOut = after(bookmarked, SignedOut());
    expect(signedOut.reader).toMatchObject({ userId: null, groupId: null, bookmarks: [] });
    expect(after(signedOut, bookmarks).reader?.bookmarks).toEqual([]);
  });

  it("requires a fresh club response before restoring for a different account", () => {
    const replacement = { ...reader, id: "reader-2" };
    const [changed, commands] = update(inClub, LoadedSession({ user: replacement }));
    expect(changed.reader?.userId).toBeNull();
    expect(commandNames(commands)).toContain("LoadGroup");

    const stale = after(changed, loaded);
    expect(stale.reader?.userId).toBeNull();
    const members = [{ ...replacement, role: "owner" as const }];
    expect(after(stale, LoadedGroup({ ...loaded, members })).reader?.userId).toBe("reader-2");
  });

  it("stops syncing when a club refresh reports lost membership", () => {
    expect(inClub.reader?.userId).toBe(reader.id);
    expect(after(inClub, asVisitor).reader?.userId).toBeNull();
  });
});

it("keeps a saved nickname and photo on the viewer's roster entry", () => {
  const profile = { id: reader.id, displayName: "Ishmael" };
  const saved = after(
    inClub,
    SavedClubProfile({ profile }),
    UploadedAvatar({ imageId: "image-1" }),
  );
  expect(saved.members).toMatchObject([{ name: "Ishmael", avatarImageId: "image-1" }]);
});

describe("a jump into a book that is not open", () => {
  const anchor = { kind: "epub-cfi" as const, value: "epubcfi(/6/8)" };
  const jump = JumpedToHighlight({ sourceId: "source-2", anchor });

  it("opens that book and waits for it before going anywhere", () => {
    const [switching, commands] = update(inClub, jump);
    expect(switching.reader).toMatchObject({ sourceId: "source-2", loading: true });
    expect(commandNames(commands)).not.toContain("GoToReaderAnchor");

    const [arrived, jumping] = update(
      switching,
      OpenedEpub({ sourceId: "source-2", title: "The Other Book", place: null }),
    );
    expect(arrived.pendingJump).toBeNull();
    expect(commandNames(jumping)).toContain("GoToReaderAnchor");
  });

  it("is dropped when the reader goes somewhere else instead", () => {
    const switching = after(inClub, jump);
    expect(after(switching, SelectedBook({ sourceId: "source-1" })).pendingJump).toBeNull();
    expect(after(switching, Navigated({ route: Home() })).pendingJump).toBeNull();
  });
});

it("saves the title a book file carries only for a club that has none and may be told", () => {
  const saves = (group: GroupSummary, role: "admin" | "member") => {
    const opened = after(
      signedIn,
      Navigated({ route: Club({ groupRef }) }),
      LoadedGroup({ ...loaded, group, membership: { isMember: true, role } }),
    );
    const parsed = OpenedEpub({ sourceId: "source-1", title: "Moby Dick", place: null });
    return commandNames(update(opened, parsed)[1]).includes(SaveParsedBookTitle.name);
  };
  expect(saves(club, "admin")).toBe(true);
  expect(saves(club, "member")).toBe(false);
  expect(saves({ ...club, bookTitles: { "source-1": "The Whale" } }, "admin")).toBe(false);
});

describe("a finished upload", () => {
  const file = new File(["book"], "book.epub");
  const uploading = after(inClub, OpenedOverlay({ overlay: "upload" }), SelectedBookFile({ file }));
  const finished = UploadedBook({ groupRef, file, sourceId: "source-3" });

  it("closes its own modal and opens the book", () => {
    const [closed, commands] = update(uploading, finished);
    expect(closed.overlay).toBeNull();
    expect(commandNames(commands)).toEqual([RememberSelectedSource.name, "LoadGroup"]);
  });

  it("leaves an overlay opened since then, or another chosen book, alone", () => {
    const elsewhere = after(uploading, ClosedOverlay(), OpenedSettings({ category: null }));
    expect(after(elsewhere, finished).overlay).toBe("settings");

    const choosing = after(
      uploading,
      ClosedOverlay(),
      OpenedOverlay({ overlay: "upload" }),
      SelectedBookFile({ file: new File(["next"], "next.epub") }),
    );
    expect(after(choosing, finished)).toEqual(choosing);
  });
});

describe("home", () => {
  const place = (groupId: string, page: number, updatedAt: string) => ({
    kind: "pdf" as const,
    groupId,
    sourceId: "source-1",
    page,
    scrollRatio: 0,
    zoom: 100,
    percentage: 0.1,
    updatedAt,
  });
  const places = [place(club.groupId, 13, "2026-08-22T12:00:00.000Z")];
  const atHome = after(
    initial,
    LoadedSession({ user: reader }),
    LoadedGroups({ userId: reader.id, groups: [club] }),
  );

  it("asks for the reader's places once a visit", () => {
    const [opened, commands] = update(initial, LoadedSession({ user: reader }));
    expect(commandNames(commands)).toContain("LoadPlaces");
    const [again, repeated] = update(opened, LoadedSession({ user: reader }));
    expect(commandNames(repeated)).not.toContain("LoadPlaces");
    const returned = after(again, Navigated({ route: Club({ groupRef }) }));
    expect(commandNames(update(returned, Navigated({ route: Home() }))[1])).toContain("LoadPlaces");
  });

  it("reads a page's picture once, and lets go of all of it with the reader", () => {
    const [placed, commands] = update(atHome, LoadedPlaces({ userId: reader.id, places }));
    expect(commandNames(commands)).toEqual(["LoadPagePicture"]);
    const picture = { dataUrl: "data:,", page: 13 };
    const [shown, further] = update(placed, LoadedPagePicture({ sourceId: "source-1", picture }));
    expect(further).toEqual([]);
    expect(shown.home.pictures).toEqual({ "source-1": picture });

    expect(after(shown, SignedOut()).home).toEqual(closedHome);
    const replaced = after(shown, LoadedSession({ user: { ...reader, id: "reader-2" } }));
    expect(replaced.home).toMatchObject({ userId: "reader-2", places: [], pictures: {} });
    const late = LoadedPlaces({ userId: reader.id, places });
    expect(after(replaced, late).home.places).toEqual([]);
  });
});

describe("a reply about a club the reader has left", () => {
  const other = clubWith(
    { "source-9": "epub" },
    { groupId: "group-2", slug: "other", publicId: "beta", displayName: "Other" },
  );
  const movedOn = after(
    { ...inClub, groups: [club, other] },
    Navigated({ route: Club({ groupRef: "other-beta" }) }),
    LoadedGroup({ ...loaded, groupRef: "other-beta", group: other }),
  );
  const group = { ...club, slug: "the-whale", displayName: "The Whale" };

  it.each([
    RenamedGroup({ group }),
    RenamedBook({ group }),
    SavedParsedBookTitle({ group }),
    JoinedGroup({ group }),
    LoadedGroup({ ...loaded, group }),
    FailedGroup({ groupRef, reason: "notfound" }),
    DeletedBook({ groupRef, group: { ...group, sources: ["source-2"] } }),
    SavedBookMetadata({ groupRef, sourceId: "source-1", group }),
    ChangedMemberRole({ groupRef, members: [] }),
    UploadedBook({ groupRef, file: new File([], "book.epub"), sourceId: "source-3" }),
  ])("leaves the club on screen, its socket, and its URL alone after $_tag", (reply) => {
    const [next, commands] = update(movedOn, reply);
    expect(next.currentGroup, "the note socket follows currentGroup").toEqual(other);
    expect(next.members).toEqual(movedOn.members);
    expect(next.reader?.sourceId).toBe("source-9");
    expect(commands).toEqual([]);
  });

  it("still updates the club list after a rename", () => {
    const names = after(movedOn, RenamedGroup({ group })).groups.map((entry) => entry.displayName);
    expect(names).toEqual(["The Whale", "Other"]);
  });
});
