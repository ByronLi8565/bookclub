// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import {
  ChangedOnline,
  FailedGroup,
  FailedGroups,
  LoadGroup,
  LoadGroups,
  LoadedGroup,
  LoadedGroups,
  update,
} from "../../client/foldkit/application.ts";
import { LoadSession, LoadedSession, NoSession } from "../../client/foldkit/login.ts";
import { Club } from "../../client/foldkit/routes.ts";
import {
  answers,
  clubWith,
  commandNames,
  initial,
  reader,
  run,
  unreachable,
} from "../fixtures/application.ts";

const group = clubWith({});
const groupRef = "club-alpha";
const view = { group, membership: { isMember: true, role: "owner" as const }, members: [] };
const [signedIn] = update(initial, LoadedSession({ user: reader }));

const cachedReader = () => localStorage.getItem("bookclub.session.user");

beforeEach(() => {
  localStorage.clear();
  unreachable();
});

describe("who is signed in", () => {
  it("is nobody once a server that answers says so", async () => {
    answers(200, { user: reader });
    expect(await run(LoadSession())).toEqual(LoadedSession({ user: reader }));
    answers(401, { _tag: "Unauthenticated", error: "unauthenticated" });
    expect(await run(LoadSession())).toEqual(NoSession());
    expect(cachedReader()).toBeNull();
    expect(update({ ...signedIn, groups: [group] }, NoSession())[0].groups).toEqual([]);
  });

  it.each([
    ["never answers", unreachable],
    ["asks for patience", () => answers(429, "no")],
    ["is in trouble", () => answers(503, "no")],
  ])("is whoever this device remembers when the server %s", async (_, trouble) => {
    trouble();
    expect(await run(LoadSession())).toEqual(NoSession());
    localStorage.setItem("bookclub.session.user", JSON.stringify(reader));
    expect(await run(LoadSession())).toEqual(LoadedSession({ user: reader }));
    expect(cachedReader()).not.toBeNull();
  });
});

describe("the club list", () => {
  it("paints from this device's copy, and keeps it when the refresh fails", async () => {
    answers(200, { groups: [group] });
    await run(LoadGroups({ userId: reader.id }));
    const [painted] = update(initial, LoadedSession({ user: reader }));
    expect(painted.groups).toEqual([group]);
    expect(update(painted, FailedGroups({ userId: reader.id }))).toEqual([
      { ...painted, groupsStatus: "failed" },
      [],
    ]);
  });

  it("ignores a list that belongs to an earlier reader", () => {
    const late = LoadedGroups({ userId: "another-reader", groups: [group] });
    expect(update(signedIn, late)).toEqual([signedIn, []]);
  });
});

describe("opening a club", () => {
  const failed = (reason: "offline" | "failed" | "notfound") => FailedGroup({ groupRef, reason });

  it("falls back to the copy on this device, but believes a server that says it is gone", async () => {
    localStorage.setItem("bookclub.session.user", JSON.stringify(reader));
    answers(200, view);
    const loaded = LoadedGroup({ groupRef, ...view, lastSourceId: null });
    expect(await run(LoadGroup({ groupRef }))).toEqual(loaded);
    unreachable();
    expect(await run(LoadGroup({ groupRef }))).toEqual(loaded);
    answers(404, { error: "not_found" });
    expect(await run(LoadGroup({ groupRef }))).toEqual(failed("notfound"));
  });

  it("tells being offline apart from a server that failed", async () => {
    expect(await run(LoadGroup({ groupRef }))).toEqual(failed("offline"));
    answers(500, "no");
    expect(await run(LoadGroup({ groupRef }))).toEqual(failed("failed"));
  });

  it("happens again when the connection comes back", () => {
    const stranded = { ...signedIn, online: false, route: Club({ groupRef }) };
    expect(commandNames(update(stranded, ChangedOnline({ online: true }))[1])).toEqual([
      "LoadSession",
      "LoadGroup",
    ]);
  });
});
