// @vitest-environment jsdom

import { Story } from "foldkit";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ChangedOnline,
  FailedGroup,
  FailedGroups,
  LoadGroup,
  LoadGroups,
  LoadSession,
  LoadedGroup,
  LoadedGroups,
  LoadedSession,
  DismissToastLater,
  DismissedToast,
  Navigated,
  NoSession,
  initFromUrl,
  update,
} from "../../client/foldkit/application.ts";
import { Club, Home } from "../../client/foldkit/routes.ts";
import { CompletedSettingsAction, LoadUserPrefs } from "../../client/foldkit/settings.ts";
import {
  answers,
  clubWith,
  commandNames,
  initial,
  reader,
  run,
  unreachable,
  urlOf,
} from "../fixtures/application.ts";

/**
 * The offline-first behaviour React had and the Foldkit client lost: a reader
 * who reloads stays signed in, a reader with no connection still sees their
 * clubs and can open one they have read, and a club that cannot be opened says
 * why instead of spinning.
 *
 * These are deliberately about where the Model's data comes from and what
 * happens when a fetch fails, which is exactly what the parity suite cannot
 * see — it compares markup for a Model that is handed to it.
 */

const group = clubWith({}, { slug: "club-alpha", publicId: "public-1", displayName: "Club Alpha" });

const groupRef = "club-alpha-public-1";

const membership = { isMember: true, role: "owner" } as const;

beforeEach(() => {
  localStorage.clear();
  unreachable();
});

describe("asking who is signed in", () => {
  it("asks on the first paint of any URL", () => {
    // The regression this guards: nothing called `/auth/me`, so a reader with a
    // perfectly good cookie was shown the signed-out page and the app made no
    // request at all.
    const [, commands] = initFromUrl(urlOf("/"));
    expect(commandNames(commands)).toContain("LoadSession");

    const [, onAClub] = initFromUrl(urlOf("/clubs/club-alpha-public-1"));
    expect(commandNames(onAClub)).toEqual(["LoadSession", "LoadGroup"]);
  });

  it("believes a server that names the reader, and writes it down", async () => {
    answers(200, { user: reader });
    expect(await run(LoadSession())).toEqual(LoadedSession({ user: reader }));
    expect(JSON.parse(localStorage.getItem("bookclub.session.user") ?? "null")).toEqual(reader);
  });

  it("believes a server that says nobody, and forgets what it knew", async () => {
    localStorage.setItem("bookclub.session.user", JSON.stringify(reader));
    answers(401, { _tag: "Unauthenticated", error: "unauthenticated" });
    expect(await run(LoadSession())).toEqual(NoSession());
    // A server that answered is authoritative; keeping the cached reader here
    // would show a signed-in app to someone whose session has expired.
    expect(localStorage.getItem("bookclub.session.user")).toBeNull();
  });

  it("keeps the reader signed in when the server never answers", async () => {
    localStorage.setItem("bookclub.session.user", JSON.stringify(reader));
    expect(await run(LoadSession())).toEqual(LoadedSession({ user: reader }));
    expect(localStorage.getItem("bookclub.session.user")).not.toBeNull();
  });

  it.each([429, 500, 503])("keeps the reader signed in through a %i", async (status) => {
    localStorage.setItem("bookclub.session.user", JSON.stringify(reader));
    answers(status, "no");
    expect(await run(LoadSession())).toEqual(LoadedSession({ user: reader }));
    expect(localStorage.getItem("bookclub.session.user")).not.toBeNull();
  });

  it("is anonymous when the server never answers and nothing was cached", async () => {
    expect(await run(LoadSession())).toEqual(NoSession());
  });

  it("says nothing when nobody is signed in", () => {
    Story.story(
      update,
      Story.given(initial),
      Story.message(NoSession()),
      Story.model((model) => {
        expect(model.session._tag).toBe("AnonymousSession");
        // An anonymous visitor is an ordinary state. React raised no toast for
        // it and neither does this.
        expect(model.toasts).toEqual([]);
      }),
    );
  });

  it("takes the last reader's clubs off screen when their session has expired", () => {
    Story.story(
      update,
      Story.given({
        ...initial,
        session: { _tag: "AuthenticatedSession", user: reader },
        groups: [group],
      }),
      Story.message(NoSession()),
      Story.model((model) => expect(model.groups).toEqual([])),
    );
  });
});

describe("the club list without a connection", () => {
  it("writes the list down when the server answers", async () => {
    answers(200, { groups: [group] });
    expect(await run(LoadGroups({ userId: reader.id }))).toEqual(
      LoadedGroups({ userId: reader.id, groups: [group] }),
    );
    expect(JSON.parse(localStorage.getItem(`bookclub.groups.${reader.id}`) ?? "null")).toEqual([
      group,
    ]);
  });

  it("paints the clubs this device already knows the moment the reader is known", () => {
    localStorage.setItem(`bookclub.groups.${reader.id}`, JSON.stringify([group]));
    Story.story(
      update,
      Story.given({ ...initial, session: { _tag: "AuthenticatedSession", user: reader } }),
      Story.message(LoadedSession({ user: reader })),
      // No network answer has arrived yet, and the list is already there.
      Story.model((model) => expect(model.groups).toEqual([group])),
      Story.Command.resolve(LoadGroups, FailedGroups({ userId: reader.id })),
      Story.Command.resolve(LoadUserPrefs, CompletedSettingsAction()),
      Story.model((model) => expect(model.groups).toEqual([group])),
    );
  });

  it("keeps the cached list on screen when the refresh fails", () => {
    Story.story(
      update,
      Story.given({
        ...initial,
        session: { _tag: "AuthenticatedSession", user: reader },
        groups: [group],
      }),
      Story.message(FailedGroups({ userId: reader.id })),
      Story.model((model) => {
        expect(model.groups).toEqual([group]);
        expect(model.toasts).toEqual([]);
      }),
    );
  });

  it("says so only when there is nothing behind the failure", () => {
    Story.story(
      update,
      Story.given({ ...initial, session: { _tag: "AuthenticatedSession", user: reader } }),
      Story.message(FailedGroups({ userId: reader.id })),
      Story.Command.resolve(DismissToastLater, DismissedToast({ id: "not-this-one" })),
      Story.model((model) => {
        expect(model.toasts[0]?.title).toBe("Couldn't load your clubs");
        expect(model.toasts[0]?.message).toBe("The server had a problem. Try again later.");
        expect(model.toasts[0]?.type).toBe("error");
      }),
    );
  });

  it("blames the connection for a missing list only when there is none", () => {
    const signedIn = {
      ...initial,
      session: { _tag: "AuthenticatedSession" as const, user: reader },
    };
    const [told] = update({ ...signedIn, online: false }, FailedGroups({ userId: reader.id }));
    expect(told.toasts[0]?.message).toBe("You appear to be offline. Try again later.");
  });

  it("ignores a club list that belongs to an earlier reader", () => {
    const [signedIn] = update(initial, LoadedSession({ user: reader }));
    const [afterLateAnswer] = update(
      signedIn,
      LoadedGroups({ userId: "another-reader", groups: [group] }),
    );

    expect(afterLateAnswer.groups).toEqual([]);
    expect(afterLateAnswer.groupsStatus).toBe("loading");
  });
});

describe("opening a club without a connection", () => {
  const view = { group, membership, members: [] };

  it("writes the club down when the server answers", async () => {
    localStorage.setItem("bookclub.session.user", JSON.stringify(reader));
    answers(200, view);
    expect(await run(LoadGroup({ groupRef }))).toEqual(LoadedGroup({ groupRef, ...view }));
    expect(
      JSON.parse(
        localStorage.getItem(`bookclub.groupview.${reader.id}.club-alpha-public-1`) ?? "null",
      ).group.displayName,
    ).toBe("Club Alpha");
  });

  it("opens a club it has read before when the server never answers", async () => {
    localStorage.setItem("bookclub.session.user", JSON.stringify(reader));
    localStorage.setItem(
      `bookclub.groupview.${reader.id}.club-alpha-public-1`,
      JSON.stringify(view),
    );
    expect(await run(LoadGroup({ groupRef }))).toEqual(LoadedGroup({ groupRef, ...view }));
  });

  it("admits it is offline for a club it has never read", async () => {
    expect(await run(LoadGroup({ groupRef }))).toEqual(
      FailedGroup({ groupRef, reason: "offline" }),
    );
  });

  it("does not call a server that failed being offline", async () => {
    answers(500, "no");
    expect(await run(LoadGroup({ groupRef }))).toEqual(FailedGroup({ groupRef, reason: "failed" }));
  });

  it("reports a club the server says is not there, even with a cache to fall back on", async () => {
    localStorage.setItem("bookclub.session.user", JSON.stringify(reader));
    localStorage.setItem(
      `bookclub.groupview.${reader.id}.club-alpha-public-1`,
      JSON.stringify(view),
    );
    // A deleted club must not keep opening from a stale copy for ever.
    answers(404, { error: "not_found" });
    expect(await run(LoadGroup({ groupRef }))).toEqual(
      FailedGroup({ groupRef, reason: "notfound" }),
    );
  });

  it("turns each answer into a page rather than a spinner behind a toast", () => {
    const onAClub = { ...initial, route: Club({ groupRef }) };

    Story.story(
      update,
      Story.given(onAClub),
      Story.message(FailedGroup({ groupRef, reason: "notfound" })),
      Story.model((model) => expect(model.clubError).toBe("notfound")),
      // Leaving the club clears the answer, so the next one does not open under
      // the last one's error.
      Story.message(Navigated({ route: Home() })),
      Story.model((model) => expect(model.clubError).toBeNull()),
    );

    Story.story(
      update,
      Story.given(onAClub),
      Story.message(FailedGroup({ groupRef, reason: "offline" })),
      Story.model((model) => expect(model.clubError).toBe("offline")),
    );
  });

  it("does not let a slower club request replace the route that won the race", () => {
    const onAnotherClub = { ...initial, route: Club({ groupRef: "club-beta-public-2" }) };
    const [afterLateAnswer] = update(onAnotherClub, LoadedGroup({ groupRef, ...view }));

    expect(afterLateAnswer.currentGroup).toBeNull();
    expect(afterLateAnswer.route).toEqual(Club({ groupRef: "club-beta-public-2" }));
  });

  it("clears the previous club while navigating to a different one", () => {
    const [navigated] = update(
      { ...initial, currentGroup: group, membership, members: [] },
      Navigated({ route: Club({ groupRef: "club-beta-public-2" }) }),
    );

    expect(navigated.currentGroup).toBeNull();
    expect(navigated.membership).toBeNull();
  });
});

describe("coming back online", () => {
  it("reloads the club the reader is standing in", () => {
    Story.story(
      update,
      Story.given({ ...initial, online: false, route: Club({ groupRef }), clubError: "offline" }),
      Story.message(ChangedOnline({ online: true })),
      Story.Command.expectExact(LoadSession(), LoadGroup({ groupRef })),
      Story.Command.resolve(LoadSession, NoSession()),
      Story.Command.resolve(LoadGroup, FailedGroup({ groupRef, reason: "offline" })),
    );
  });

  it("asks nothing on the way out", () => {
    Story.story(
      update,
      Story.given(initial),
      Story.message(ChangedOnline({ online: false })),
      Story.model((model) => expect(model.online).toBe(false)),
    );
  });
});
