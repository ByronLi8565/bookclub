// @vitest-environment jsdom

import { Effect, Option, Schema } from "effect";
import { Story, Url } from "foldkit";
import { describe, expect, it, vi } from "vitest";
import {
  DismissedToast,
  DismissToastLater,
  errorToast,
  FailedClientCommand,
  FailedGroup,
  ChangedLoginEmail,
  LeftTheApp,
  LoadGroup,
  LoadedGroup,
  PasskeyLogin,
  PushUrl,
  RenamedBook,
  ReplaceUrl,
  RenamedGroup,
  FailedJoin,
  JoinGroup,
  JoinedGroup,
  SaveParsedBookTitle,
  SavedParsedBookTitle,
  SelectedBook,
  RestoredSelectedSource,
  ChangedNewGroupName,
  ClosedOverlay,
  CreateGroup,
  CreatedGroup,
  FailedCreateGroup,
  StartedCreatingClub,
  SubmittedNewGroup,
  ChangedLoginPassword,
  LoadGroups,
  LoadSession,
  LoadedSession,
  LoadedGroups,
  Model,
  Navigated,
  NoOverlay,
  NoSession,
  PasswordLogin,
  RememberSelectedSource,
  RequestedSignOut,
  SessionExpired,
  SignOut,
  SignedOut,
  SubmittedLogin,
  SubmittedLoginCode,
  SentLoginCode,
  StartLogin,
  VerifyLoginCode,
  FailedLogin,
  DismissedLogin,
  CloseLoginAfterSuccess,
  ChangedLoginCode,
  CompletedAccountAction,
  CommandPaletteOverlay,
  CompletedPasskeyRegistration,
  FailedAccountSecurity,
  LoginOverlay,
  LoadAccountSecurity,
  LoadedAccountSecurity,
  OpenedOverlay,
  RequestedSetPassword,
  SetAccountPassword,
  SettingsOverlay,
  UploadOverlay,
  init,
  initFromUrl,
  update,
  type Model as AppModel,
} from "../../client/foldkit/application.ts";
import {
  CompletedReaderAction,
  RequestedPositionSync,
  RestoredReaderBookmarks,
  RestoredReaderPosition,
} from "../../client/foldkit/reader.ts";
import { FailedInviteLinkCopy } from "../../client/foldkit/invite.ts";
import { Club, Home } from "../../client/foldkit/routes.ts";
import { InvokedUserCommand } from "../../client/foldkit/userCommands.ts";
import {
  ChangedMemberRole,
  DeletedBook,
  FailedBookDelete,
  FailedBookDownload,
  FailedBookMetadata,
  FailedRoleChange,
  SavedBookMetadata,
} from "../../client/foldkit/presence.ts";
import { RejectedNoteOperations } from "../../client/foldkit/resources/noteAgent.ts";
import {
  CompletedBookInspection,
  FailedBookUpload,
  InspectBook,
  SelectedBookFile,
  SubmittedBookUpload,
  UploadBook,
  UploadedBook,
} from "../../client/foldkit/upload.ts";
import {
  CompletedSettingsAction,
  LoadUserPrefs,
  SaveClubProfile,
  SavedClubProfile,
  SubmittedDisplayName,
  UploadedAvatar,
} from "../../client/foldkit/settings.ts";
import { ToggledBookMenu } from "../../client/foldkit/reader.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";

/** The generated client resolves `fetch` once and holds it, so one stub that
 *  delegates to a swappable answer is what lets each test choose one. */
let respond: () => Promise<Response> = () => Promise.reject(new TypeError("Failed to fetch"));
vi.stubGlobal("fetch", () => respond());

const reader = { id: "reader-1", email: "reader@example.com", name: "Reader" };

const club: GroupSummary = {
  groupId: "group-1",
  slug: "club",
  publicId: "alpha",
  displayName: "Club",
  ownerId: reader.id,
  sources: ["source-1", "source-2"],
  bookTitles: {},
  sourceMeta: {
    "source-1": { kind: "pdf", contentType: "application/pdf", size: 1, addedBy: reader.id },
    "source-2": { kind: "pdf", contentType: "application/pdf", size: 1, addedBy: reader.id },
  },
  memberCount: 1,
};

/** A signed-in member standing in a loaded club with no book open yet. */
const inClub = (): AppModel => {
  const [initial] = init();
  const [signedIn] = update(initial, LoadedSession({ user: reader }));
  const [routed] = update(signedIn, Navigated({ route: Club({ groupRef: "club-alpha" }) }));
  return update(
    routed,
    LoadedGroup({
      groupRef: "club-alpha",
      group: club,
      membership: { isMember: true, role: "owner" },
      members: [{ id: reader.id, name: "Reader", email: reader.email, role: "owner" }],
    }),
  )[0];
};

describe("Foldkit Bookclub boundary", () => {
  it("opens public settings without requesting private account security", () => {
    const [initial] = init();
    const [anonymous, anonymousCommands] = update(
      initial,
      OpenedOverlay({ overlay: SettingsOverlay() }),
    );
    expect(anonymous.overlay).toEqual(SettingsOverlay());
    expect(anonymousCommands.map((command) => command.name)).not.toContain(
      LoadAccountSecurity.name,
    );
  });

  it("does not expose empty account security state while its request is pending", () => {
    const [initial] = init();
    const user = { id: "reader-1", email: "reader@example.com", name: "Reader" };
    const [signedIn] = update(initial, LoadedSession({ user }));
    const [opened, commands] = update(signedIn, OpenedOverlay({ overlay: SettingsOverlay() }));

    expect(opened.accountSecurityStatus).toBe("loading");
    expect(commands.map(({ name, args }) => ({ name, args }))).toContainEqual({
      name: LoadAccountSecurity.name,
      args: { userId: user.id },
    });

    const [ignored, ignoredCommands] = update(
      opened,
      RequestedSetPassword({ password: "long-enough" }),
    );
    expect(ignored.accountBusy).toBe(false);
    expect(ignoredCommands).toEqual([]);

    const [ready] = update(
      opened,
      LoadedAccountSecurity({ userId: user.id, passkeys: [], hasPassword: false }),
    );
    const [saving, saveCommands] = update(ready, RequestedSetPassword({ password: "long-enough" }));
    expect(saving.accountBusy).toBe(true);
    expect(saveCommands.map((command) => command.name)).toEqual([SetAccountPassword.name]);

    const [refreshing, refreshCommands] = update(
      saving,
      CompletedAccountAction({ title: "Password saved", message: "Saved." }),
    );
    expect(refreshing.accountSecurityStatus).toBe("loading");
    expect(refreshCommands.map((command) => command.name)).toContain(LoadAccountSecurity.name);
  });

  it("ignores account security answers for an earlier reader", () => {
    const [initial] = init();
    const user = { id: "reader-1", email: "reader@example.com", name: "Reader" };
    const [signedIn] = update(initial, LoadedSession({ user }));

    const [lateSuccess] = update(
      signedIn,
      LoadedAccountSecurity({ userId: "reader-2", passkeys: [], hasPassword: true }),
    );
    expect(lateSuccess.hasPassword).toBe(false);

    const [lateFailure] = update(signedIn, FailedAccountSecurity({ userId: "reader-2" }));
    expect(lateFailure.toasts).toEqual([]);
  });

  it("keeps the signed-in model serializable", () => {
    const [initial] = init();
    const user = { id: "user-1", email: "reader@example.com", name: "Reader" };

    Story.story(
      update,
      Story.given(initial),
      Story.message(LoadedSession({ user })),
      Story.Command.resolve(LoadGroups, LoadedGroups({ userId: user.id, groups: [] })),
      Story.Command.resolve(LoadUserPrefs, CompletedSettingsAction()),
      Story.model((model) => {
        expect(model.session._tag).toBe("AuthenticatedSession");
        expect(Schema.decodeUnknownSync(Model)(JSON.parse(JSON.stringify(model)))).toEqual(model);
      }),
    );
  });

  it("signs out through a Command and lands on the clubs card by URL", () => {
    const [initial] = init();

    Story.story(
      update,
      Story.given({ ...initial, route: Club({ groupRef: "club-ref" }) }),
      Story.message(RequestedSignOut()),
      Story.Command.resolve(SignOut, SignedOut()),
      // Signing out navigates by URL rather than by assignment, so the address
      // bar can never disagree with the Model about where the reader is.
      Story.Command.expectExact(PushUrl({ href: "/" })),
      Story.Command.resolve(PushUrl, LeftTheApp()),
      Story.model((model) => expect(model.session._tag).toBe("AnonymousSession")),
    );
  });

  it("routes and submits the serializable password form through a generated-client Command", () => {
    const [initial] = init();

    Story.story(
      update,
      Story.given(initial),
      Story.message(ChangedLoginEmail({ email: "reader@example.com" })),
      Story.message(ChangedLoginPassword({ password: "secret-password" })),
      Story.message(SubmittedLogin()),
      Story.Command.expectExact(
        PasswordLogin({ email: "reader@example.com", password: "secret-password" }),
      ),
      Story.Command.resolve(
        PasswordLogin,
        LoadedSession({ user: { id: "reader-1", email: "reader@example.com", name: "Reader" } }),
      ),
      Story.Command.resolve(LoadGroups, LoadedGroups({ userId: "reader-1", groups: [] })),
      Story.Command.resolve(LoadUserPrefs, CompletedSettingsAction()),
    );
  });
  it("falls back to a mailed code when no password was typed", () => {
    const [initial] = init();

    Story.story(
      update,
      Story.given(initial),
      Story.message(OpenedOverlay({ overlay: LoginOverlay() })),
      Story.message(ChangedLoginEmail({ email: "reader@example.com" })),
      Story.message(SubmittedLogin()),
      Story.Command.expectExact(StartLogin({ email: "reader@example.com" })),
      Story.Command.resolve(StartLogin, SentLoginCode()),
      Story.model((model) => {
        expect(model.loginStep).toBe("code");
        expect(model.loginBusy).toBe(false);
      }),
      Story.message(ChangedLoginCode({ code: "123456" })),
      Story.message(SubmittedLoginCode()),
      Story.Command.expectExact(VerifyLoginCode({ email: "reader@example.com", code: "123456" })),
      Story.Command.resolve(
        VerifyLoginCode,
        LoadedSession({ user: { id: "reader-1", email: "reader@example.com", name: "Reader" } }),
      ),
      Story.Command.resolve(LoadGroups, LoadedGroups({ userId: "reader-1", groups: [] })),
      Story.Command.resolve(LoadUserPrefs, CompletedSettingsAction()),
      // The modal says it worked before it goes away, so it is still up.
      Story.model((model) => {
        expect(model.loginStep).toBe("done");
        expect(model.overlay._tag).toBe("LoginOverlay");
      }),
      Story.Command.resolve(CloseLoginAfterSuccess, DismissedLogin()),
      Story.model((model) => {
        expect(model.overlay._tag).toBe("NoOverlay");
        expect(model.loginStep).toBe("email");
        expect(model.loginEmail).toBe("");
      }),
    );
  });

  it("turns an API error code into the sentence the reader sees", () => {
    const [initial] = init();

    Story.story(
      update,
      Story.given(initial),
      Story.message(OpenedOverlay({ overlay: LoginOverlay() })),
      Story.message(ChangedLoginEmail({ email: "reader@example.com" })),
      Story.message(ChangedLoginPassword({ password: "wrong" })),
      Story.message(SubmittedLogin()),
      Story.model((model) => expect(model.loginBusy).toBe(true)),
      Story.Command.resolve(PasswordLogin, FailedLogin({ error: "bad_password" })),
      Story.model((model) => {
        expect(model.loginBusy).toBe(false);
        expect(model.loginError).toBe("Wrong password. Try again, or sign in with a code.");
        // A wrong password leaves the form where it was so a code can be asked for.
        expect(model.loginStep).toBe("email");
      }),
    );
  });
  it("asks for a club name only once the reader asks to create one", () => {
    const [initial] = init();
    const group = { ...club, slug: "new-club", publicId: "public-1" };

    Story.story(
      update,
      Story.given(initial),
      Story.model((model) => expect(model.creatingClub).toBe(false)),
      Story.message(StartedCreatingClub()),
      Story.message(ChangedNewGroupName({ name: "New Club" })),
      Story.message(SubmittedNewGroup()),
      Story.Command.expectExact(CreateGroup({ displayName: "New Club" })),
      // A second submit while the first is still in flight would create two
      // clubs, so the pending flag is what closes the form to it.
      Story.model((model) => expect(model.newGroupPending).toBe(true)),
      Story.Command.resolve(CreateGroup, CreatedGroup({ group })),
      Story.Command.expectExact(PushUrl({ href: "/clubs/new-club-public-1" })),
      Story.Command.resolve(PushUrl, LeftTheApp()),
      Story.message(Navigated({ route: Club({ groupRef: "new-club-public-1" }) })),
      // Loading the club itself is another story's subject; this one ends at
      // the route the push produced.
      Story.Command.resolve(
        LoadGroup,
        FailedGroup({ groupRef: "new-club-public-1", reason: "notfound" }),
      ),
      Story.model((model) => {
        expect(model.creatingClub).toBe(false);
        expect(model.newGroupName).toBe("");
        expect(model.route).toEqual(Club({ groupRef: "new-club-public-1" }));
      }),
    );
  });

  it("says why a club name was refused, in the field and in a toast", () => {
    const [initial] = init();

    Story.story(
      update,
      Story.given({ ...initial, creatingClub: true, newGroupName: "x".repeat(200) }),
      Story.message(SubmittedNewGroup()),
      Story.Command.resolve(CreateGroup, FailedCreateGroup({ error: "too_long" })),
      Story.Command.resolve(DismissToastLater, DismissedToast({ id: "not-this-one" })),
      Story.model((model) => {
        expect(model.newGroupError).toBe("That name is too long! 100 characters max.");
        expect(model.newGroupPending).toBe(false);
        expect(model.toasts[0]?.message).toBe("That name is too long! 100 characters max.");
        // The field stays up so the name can be shortened rather than retyped.
        expect(model.creatingClub).toBe(true);
      }),
    );
  });

  it("takes a toast off screen when its own timer comes back", () => {
    const [initial] = init();
    const toast = errorToast("Rename failed", "Couldn't rename the club.");

    Story.story(
      update,
      Story.given({ ...initial, toasts: [toast] }),
      Story.message(DismissedToast({ id: toast.id })),
      Story.model((model) => expect(model.toasts).toEqual([])),
    );
  });
});

describe("the reader follows the reader's preferences", () => {
  it("opens a book in the page layout and arrow keys that were chosen", () => {
    const model = inClub();
    const [opened] = update(
      {
        ...model,
        settings: {
          ...model.settings,
          prefs: {
            ...model.settings.prefs,
            reader: { ...model.settings.prefs.reader, pdfPageLayout: "auto", smartArrows: "off" },
          },
        },
      },
      SelectedBook({ sourceId: "source-1" }),
    );

    expect(opened.reader?.layout).toBe("auto");
    expect(opened.reader?.smartArrows).toBe("off");
  });

  it("flips the layout that is showing, and the stored preference with it", () => {
    const [opened] = update(inClub(), SelectedBook({ sourceId: "source-1" }));
    const shown = opened.reader?.layout;
    const [toggled] = update(opened, InvokedUserCommand({ id: "reader.layout" }));

    expect(toggled.reader?.layout).not.toBe(shown);
    expect(toggled.settings.prefs.reader.pdfPageLayout).toBe(toggled.reader?.layout);
    const [back] = update(toggled, InvokedUserCommand({ id: "reader.layout" }));
    expect(back.reader?.layout).toBe(shown);
  });
});

it("does not restore the last book from a club the reader left", () => {
  const [opened] = update(inClub(), SelectedBook({ sourceId: "source-1" }));
  const [late, commands] = update(
    opened,
    RestoredSelectedSource({ groupId: "other-club", sourceId: "source-2" }),
  );
  expect(late.reader).toBe(opened.reader);
  expect(commands).toEqual([]);

  const [restored] = update(
    opened,
    RestoredSelectedSource({ groupId: club.groupId, sourceId: "source-2" }),
  );
  expect(restored.reader?.sourceId).toBe("source-2");
});

describe("private reader state", () => {
  const scope = { userId: reader.id, groupId: club.groupId, sourceId: "source-1" };
  const position = { kind: "pdf" as const, page: 5, scrollRatio: 0, zoom: 100, percentage: 0.4 };
  const bookmark = {
    groupId: scope.groupId,
    sourceId: scope.sourceId,
    color: "red" as const,
    position,
    updatedAt: "2026-08-22T12:00:00.000Z",
    deletedAt: null,
  };

  it("clears account bookmarks as soon as the reader signs out", () => {
    const [opened] = update(inClub(), SelectedBook({ sourceId: scope.sourceId }));
    const [restored] = update(opened, RestoredReaderPosition({ ...scope, position }));
    const [bookmarked] = update(
      restored,
      RestoredReaderBookmarks({ ...scope, bookmarks: [bookmark] }),
    );
    expect(bookmarked.reader?.bookmarks).toEqual([bookmark]);

    const [signedOut] = update(bookmarked, SignedOut());
    expect(signedOut.reader?.userId).toBeNull();
    expect(signedOut.reader?.groupId).toBeNull();
    expect(signedOut.reader?.bookmarks).toEqual([]);
    expect(signedOut.reader?.position).toEqual(position);
    expect(signedOut.reader?.positionStatus).toBe("ready");
    expect(update(signedOut, RequestedPositionSync())[1]).toEqual([]);
    const [late] = update(signedOut, RestoredReaderBookmarks({ ...scope, bookmarks: [bookmark] }));
    expect(late.reader?.bookmarks).toEqual([]);
  });

  it("requires a fresh club response before restoring for a different account", () => {
    const [opened] = update(inClub(), SelectedBook({ sourceId: scope.sourceId }));
    const replacement = { ...reader, id: "reader-2" };

    const [changed, commands] = update(opened, LoadedSession({ user: replacement }));
    expect(changed.reader?.userId).toBeNull();
    expect(commands.map(({ name }) => name)).toContain("LoadGroup");
    expect(commands.map(({ name }) => name)).not.toContain("RestoreReaderPosition");

    const groupReply = {
      groupRef: "club-alpha",
      group: club,
      membership: { isMember: true, role: "owner" as const },
    };
    const [stale] = update(
      changed,
      LoadedGroup({ ...groupReply, members: [{ ...reader, role: "owner" }] }),
    );
    expect(stale.reader?.userId).toBeNull();

    const [confirmed, restores] = update(
      stale,
      LoadedGroup({ ...groupReply, members: [{ ...replacement, role: "owner" }] }),
    );
    expect(confirmed.reader?.userId).toBe(replacement.id);
    expect(restores.map(({ name }) => name)).toContain("RestoreReaderPosition");
  });

  it("does not keep syncing when a club refresh reports lost membership", () => {
    const [opened] = update(inClub(), SelectedBook({ sourceId: scope.sourceId }));
    expect(opened.reader?.positionStatus).toBe("loading");

    const [removed] = update(
      opened,
      LoadedGroup({
        groupRef: "club-alpha",
        group: { ...club, sources: [], sourceMeta: {} },
        membership: { isMember: false, role: null },
        members: [],
      }),
    );
    expect(removed.reader?.userId).toBeNull();
    expect(removed.reader?.positionStatus).toBe("ready");
    expect(update(removed, RequestedPositionSync())[1]).toEqual([]);
  });
});

describe("choosing the book already open", () => {
  it("keeps the reader's place after the club has been renamed", () => {
    const [opened] = update(inClub(), SelectedBook({ sourceId: "source-1" }));
    const reading = {
      ...opened,
      reader: opened.reader && { ...opened.reader, loading: false, page: 7 },
    };
    const [renamed] = update(
      reading,
      RenamedGroup({ group: { ...club, slug: "the-whale", displayName: "The Whale" } }),
    );
    const [chosen] = update(renamed, SelectedBook({ sourceId: "source-1" }));

    expect(chosen.reader).toMatchObject({ loading: false, page: 7 });
  });

  it("keeps the reader as it is instead of waiting on a book that never reopens", () => {
    const [opened] = update(inClub(), SelectedBook({ sourceId: "source-1" }));
    const reading = {
      ...opened,
      reader: opened.reader && { ...opened.reader, loading: false, page: 7 },
    };
    const [menu] = update(reading, ToggledBookMenu());
    const [chosen] = update(menu, SelectedBook({ sourceId: "source-1" }));

    expect(chosen.reader).toEqual(reading.reader);
  });
});

describe("the viewer's own club profile", () => {
  it("keeps a saved nickname and photo on the viewer's roster entry", () => {
    Story.story(
      update,
      Story.given(inClub()),
      Story.message(SubmittedDisplayName({ groupId: club.groupId, displayName: "Ishmael" })),
      Story.Command.resolve(
        SaveClubProfile,
        SavedClubProfile({ profile: { id: reader.id, displayName: "Ishmael" } }),
      ),
      Story.Command.resolve(DismissToastLater, DismissedToast({ id: "not-this-one" })),
      Story.message(UploadedAvatar({ imageId: "image-1" })),
      Story.Command.resolve(DismissToastLater, DismissedToast({ id: "not-this-one" })),
      Story.model((model) => {
        // The settings page reads the viewer's name back from the roster; a
        // roster left alone snaps the field back to the old name.
        expect(model.members.find((member) => member.id === reader.id)).toMatchObject({
          name: "Ishmael",
          avatarImageId: "image-1",
        });
      }),
    );
  });
});

describe("a jump held for a book", () => {
  const anchor = { kind: "pdf-text" as const, page: 3, rects: [] };

  it("is dropped when the reader opens a different book instead", () => {
    const model = { ...inClub(), pendingJump: { sourceId: "source-2", anchor } };
    const [opened] = update(model, SelectedBook({ sourceId: "source-1" }));

    expect(opened.pendingJump).toBeNull();
  });

  it("is dropped when the reader leaves the club", () => {
    const model = { ...inClub(), pendingJump: { sourceId: "source-2", anchor } };
    const [left] = update(model, Navigated({ route: Home() }));

    expect(left.pendingJump).toBeNull();
  });
});

describe("a club change that did not go through", () => {
  it.each([
    ["a role change", FailedRoleChange(), "Role change failed"],
    ["an author", FailedBookMetadata(), "Save failed"],
    ["a book delete", FailedBookDelete(), "Delete failed"],
    ["a book download", FailedBookDownload(), "Download failed"],
  ])("tells the reader about %s", (_, failure, title) => {
    const [told, commands] = update(inClub(), failure);
    expect(told.toasts).toMatchObject([{ type: "error", title }]);
    expect(commands.map((command) => command.name)).toEqual([DismissToastLater.name]);
  });
});

describe("a finished upload", () => {
  const uploading = (): AppModel => {
    const [opened] = update(inClub(), OpenedOverlay({ overlay: UploadOverlay() }));
    const [chosen] = update(opened, SelectedBookFile({ file: new File(["book"], "book.epub") }));
    const [inspected] = update(
      chosen,
      CompletedBookInspection({
        book: {
          token: chosen.upload.inspectingToken ?? "",
          fileName: "book.epub",
          fileSize: 4,
          title: null,
          author: null,
          wordCount: null,
          cover: null,
          health: { status: "ok", capabilities: null, issues: [] },
        },
      }),
    );
    return update(inspected, SubmittedBookUpload({ groupRef: "club-alpha" }))[0];
  };
  const finish = (model: AppModel, token: string | null) =>
    update(
      model,
      UploadedBook({ groupRef: "club-alpha", token: token ?? "", sourceId: "source-3" }),
    );

  it("closes its own modal and opens the book", () => {
    const model = uploading();
    const [after, commands] = finish(model, model.upload.inspectingToken);
    expect(after.overlay._tag).toBe("NoOverlay");
    expect(commands.map((command) => command.name)).toContain("LoadGroup");
  });

  it("leaves an overlay opened since then, or another chosen book, alone", () => {
    const model = uploading();
    const token = model.upload.inspectingToken;
    const [closed] = update(model, ClosedOverlay());

    const [settings] = update(closed, OpenedOverlay({ overlay: SettingsOverlay() }));
    const [stillSettings, commands] = finish(settings, token);
    expect(stillSettings.overlay._tag).toBe("SettingsOverlay");
    expect(commands.map((command) => command.name)).toContain("LoadGroup");

    const [reopened] = update(closed, OpenedOverlay({ overlay: UploadOverlay() }));
    const [second] = update(reopened, SelectedBookFile({ file: new File(["next"], "next.epub") }));
    const [stillChoosing] = finish(second, token);
    expect(stillChoosing.overlay._tag).toBe("UploadOverlay");
    expect(stillChoosing.upload).toEqual(second.upload);
  });
});

describe("renaming a club", () => {
  it("keeps the club where it was in the list and replaces the URL", () => {
    const other = { ...club, groupId: "group-2", slug: "other", publicId: "beta" };
    const renamed = { ...club, slug: "the-whale", displayName: "The Whale" };

    const [renamedModel, commands] = update(
      { ...inClub(), groups: [club, other] },
      RenamedGroup({ group: renamed }),
    );
    // A rename is not somewhere new to go back from.
    expect(commands).toContainEqual(
      expect.objectContaining({ name: "ReplaceUrl", args: { href: "/clubs/the-whale-alpha" } }),
    );
    expect(renamedModel.groups.map((group) => group.displayName)).toEqual(["The Whale", "Club"]);
    expect(renamedModel.currentGroup?.displayName).toBe("The Whale");
  });
});

describe("a reply about a club the reader has left", () => {
  const other: GroupSummary = {
    ...club,
    groupId: "group-2",
    slug: "other",
    publicId: "beta",
    displayName: "Other",
    sources: ["source-9"],
    sourceMeta: { "source-9": club.sourceMeta["source-1"]! },
  };
  const otherMembers = [
    { id: reader.id, name: "Reader", email: reader.email, role: "member" as const },
  ];

  /** Asked something of club alpha, then went to club beta before it answered. */
  const movedOn = (): AppModel => {
    const [routed] = update(inClub(), Navigated({ route: Club({ groupRef: "other-beta" }) }));
    return update(
      routed,
      LoadedGroup({
        groupRef: "other-beta",
        group: other,
        membership: { isMember: true, role: "member" },
        members: otherMembers,
      }),
    )[0];
  };

  const renamed = { ...club, slug: "the-whale", displayName: "The Whale" };
  it.each([
    ["a club rename", RenamedGroup({ group: renamed })],
    ["a book rename", RenamedBook({ group: renamed })],
    ["a saved parsed title", SavedParsedBookTitle({ group: renamed })],
    ["a redeemed invite", JoinedGroup({ group: club })],
    ["a deleted book", DeletedBook({ group: { ...club, sources: ["source-2"] } })],
    ["saved book details", SavedBookMetadata({ group: renamed })],
    ["a role change", ChangedMemberRole({ groupRef: "club-alpha", members: [] })],
    [
      "a finished upload",
      UploadedBook({ groupRef: "club-alpha", token: "book-1", sourceId: "source-3" }),
    ],
  ])("leaves the club on screen, its socket, and its URL alone after %s", (_, reply) => {
    const before = movedOn();
    const [after, commands] = update(before, reply);

    expect(after.currentGroup, "the note socket follows currentGroup").toEqual(other);
    expect(after.members).toEqual(otherMembers);
    expect(after.reader?.sourceId ?? null).toBe(before.reader?.sourceId ?? null);
    expect(commands.map((command) => command.name)).not.toContainEqual(
      expect.stringMatching(/Url$|^LoadGroup$|^RememberSelectedSource$/u),
    );
  });

  it("still updates the club list after a rename", () => {
    const [after] = update(
      { ...movedOn(), groups: [club, other] },
      RenamedGroup({ group: renamed }),
    );
    expect(after.groups.map((group) => group.displayName)).toEqual(["The Whale", "Other"]);
  });
});

describe("requests that never reach the server", () => {
  it("turns a passkey sign-in with no connection into a sign-in error", async () => {
    respond = () => Promise.reject(new TypeError("Failed to fetch"));
    const failed = await Effect.runPromise(PasskeyLogin({ email: reader.email }).effect);

    expect(failed._tag).toBe("FailedLogin");
  });

  it("names a refused passkey sign-in by the server's code", async () => {
    respond = () =>
      Promise.resolve(
        new Response(JSON.stringify({ _tag: "NotFound", error: "no_passkeys" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );
    expect(await Effect.runPromise(PasskeyLogin({ email: reader.email }).effect)).toEqual(
      FailedLogin({ error: "no_passkeys" }),
    );
  });

  it("keeps running when this device's storage is full", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    try {
      respond = () => Promise.resolve(Response.json({ user: reader }));
      expect(await Effect.runPromise(LoadSession().effect)).toEqual(
        LoadedSession({ user: reader }),
      );
      respond = () => Promise.resolve(Response.json({ groups: [club] }));
      expect(await Effect.runPromise(LoadGroups({ userId: reader.id }).effect)).toEqual(
        LoadedGroups({ userId: reader.id, groups: [club] }),
      );
      await Effect.runPromise(
        RememberSelectedSource({ groupId: club.groupId, sourceId: "source-1" }).effect,
      );
    } finally {
      setItem.mockRestore();
    }
  });

  it("does not let a session check that was already in flight undo a sign-out", async () => {
    let answer: ((response: Response) => void) | undefined;
    respond = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const checking = Effect.runPromise(LoadSession().effect);
    await vi.waitFor(() => expect(answer).toBeDefined());

    respond = () => Promise.resolve(new Response(null, { status: 204 }));
    expect(await Effect.runPromise(SignOut().effect)).toEqual(SignedOut());
    answer?.(Response.json({ user: reader }));

    expect(await checking).toEqual(NoSession());
    expect(localStorage.getItem("bookclub.session.user")).toBeNull();
  });

  it("says nothing when a parsed title could not be saved", async () => {
    respond = () => Promise.reject(new TypeError("Failed to fetch"));
    const save = SaveParsedBookTitle({
      groupRef: "club-alpha",
      sourceId: "source-1",
      title: "Moby Dick",
    });
    expect(await Effect.runPromise(save.effect)).toEqual(CompletedReaderAction());
  });

  it("says a book the server refused is too large, not to try it again", async () => {
    const token = "book-1";
    await Effect.runPromise(InspectBook({ token, file: new File(["x"], "book.txt") }).effect);
    respond = () =>
      Promise.resolve(
        new Response(JSON.stringify({ _tag: "TooLarge", error: "too_large" }), {
          status: 413,
          headers: { "Content-Type": "application/json" },
        }),
      );
    const upload = { groupRef: "club-alpha", token, title: null, author: null, wordCount: null };
    expect(await Effect.runPromise(UploadBook(upload).effect)).toEqual(
      FailedBookUpload({ token, message: "That book is over the 200.0 MB limit." }),
    );
  });

  it("says in words that a sign-out did not go through", async () => {
    respond = () => Promise.reject(new TypeError("Failed to fetch"));
    expect(await Effect.runPromise(SignOut().effect)).toEqual(
      FailedClientCommand({ message: "Couldn't sign out. Try again." }),
    );
  });
});

const commandNames = (commands: readonly { readonly name: string }[]) =>
  commands.map(({ name }) => name);

describe("signing in on a club's own page", () => {
  const groupRef = "club-alpha";
  const visiting = (href: string): AppModel => {
    const url = Url.fromString(`http://localhost${href}`);
    if (Option.isNone(url)) throw new Error(`unparseable: ${href}`);
    const [cold] = initFromUrl(url.value);
    const [anonymous] = update(cold, NoSession());
    return anonymous;
  };

  it("tells a signed-out visitor's refusal apart from being offline", async () => {
    respond = () =>
      Promise.resolve(
        Response.json({ _tag: "Unauthenticated", error: "unauthenticated" }, { status: 401 }),
      );
    expect(await Effect.runPromise(LoadGroup({ groupRef }).effect)).toEqual(
      FailedGroup({ groupRef, reason: "signedout" }),
    );
  });

  it("loads the club and redeems the invite the link carried", () => {
    Story.story(
      update,
      Story.given(visiting(`/clubs/${groupRef}?invite=token-1`)),
      Story.message(FailedGroup({ groupRef, reason: "signedout" })),
      Story.message(LoadedSession({ user: reader })),
      Story.model((model) => expect(model.clubError).toBeNull()),
      Story.Command.resolve(LoadGroups, LoadedGroups({ userId: reader.id, groups: [] })),
      Story.Command.resolve(LoadUserPrefs, CompletedSettingsAction()),
      Story.Command.resolve(
        LoadGroup,
        LoadedGroup({
          groupRef,
          group: club,
          membership: { isMember: false, role: null },
          members: [],
        }),
      ),
      Story.Command.expectExact(JoinGroup({ groupRef, token: "token-1" })),
      Story.Command.resolve(JoinGroup, JoinedGroup({ group: club })),
      Story.Command.resolve(ReplaceUrl, LeftTheApp()),
    );
  });

  it("shows the club as closed, not loading forever, when the invite is refused", () => {
    const [signedIn] = update(
      visiting(`/clubs/${groupRef}?invite=spent`),
      LoadedSession({ user: reader }),
    );
    const asVisitor = LoadedGroup({
      groupRef,
      group: club,
      membership: { isMember: false, role: null },
      members: [],
    });
    const [joining] = update(signedIn, asVisitor);
    const [refused, commands] = update(joining, FailedJoin({ groupRef }));
    expect(refused.toasts.at(-1)?.title).toBe("Invite failed");
    expect(commandNames(commands)).toContain(LoadGroup.name);

    const [closed, afterwards] = update(refused, asVisitor);
    expect(closed.currentGroup).toEqual(club);
    expect(commandNames(afterwards)).not.toContain(JoinGroup.name);
  });

  it("asks for the club only once when the reader was already signed in", () => {
    const [initial] = init();
    const [cold] = update(initial, Navigated({ route: Club({ groupRef }) }));
    expect(commandNames(update(cold, LoadedSession({ user: reader }))[1])).not.toContain(
      LoadGroup.name,
    );
  });

  it("ignores the refusal of a request sent before signing in", () => {
    const [signedIn] = update(visiting(`/clubs/${groupRef}`), LoadedSession({ user: reader }));
    const [late] = update(signedIn, FailedGroup({ groupRef, reason: "signedout" }));
    expect(late).toEqual(signedIn);
  });

  it("starts the sign-in form over after signing out", () => {
    const [emailed] = update(
      visiting(`/clubs/${groupRef}`),
      ChangedLoginEmail({ email: reader.email }),
    );
    const [coded] = update(emailed, SentLoginCode());
    const [signedIn] = update(coded, LoadedSession({ user: reader }));
    const [signedOut] = update(signedIn, SignedOut());
    expect(signedOut).toMatchObject({ loginStep: "email", loginEmail: "" });
  });
});

describe("the sign-in success note", () => {
  const resumedUpload = (): AppModel => {
    const [uploading] = update(inClub(), OpenedOverlay({ overlay: UploadOverlay() }));
    const [expired] = update(uploading, SessionExpired());
    const [signedIn] = update(expired, LoadedSession({ user: reader }));
    return update(signedIn, DismissedLogin())[0];
  };

  it("does not take the resumed upload with it when its timer runs out", () => {
    const uploading = resumedUpload();
    expect(uploading.overlay).toEqual(UploadOverlay());
    expect(update(uploading, DismissedLogin())[0].overlay).toEqual(UploadOverlay());
  });

  it("is gone from behind a command palette opened over it", () => {
    const [closed] = update(
      { ...inClub(), overlay: CommandPaletteOverlay(), palettePreviousOverlay: LoginOverlay() },
      DismissedLogin(),
    );
    expect(closed.overlay).toEqual(CommandPaletteOverlay());
    expect(closed.palettePreviousOverlay).toEqual(NoOverlay());
  });
});

it("tells the reader that the invite link was not copied", () => {
  const [failed] = update(inClub(), FailedInviteLinkCopy());
  expect(failed.toasts[0]).toMatchObject({ type: "error", message: "Couldn't copy the link." });
  expect(failed.invite.copied).toBe(false);
});

it("describes a cancelled passkey setup as setup, not sign-in", () => {
  const [failed] = update(inClub(), CompletedPasskeyRegistration({ error: "passkey_cancelled" }));
  expect(failed.toasts[0]?.message).toBe("Passkey setup was cancelled.");
});

it("schedules the dismissal of the toast about skipped note changes", () => {
  const [rejected, commands] = update(inClub(), RejectedNoteOperations({ count: 1 }));
  const [toast] = rejected.toasts;
  expect(commands).toContainEqual(
    expect.objectContaining({
      name: DismissToastLater.name,
      args: { id: toast?.id, durationMs: toast?.durationMs },
    }),
  );
});
