import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backupAll } from "../server/backup.ts";
import type { Env } from "../server/env.ts";
import { AuthAgent } from "../server/state/AuthAgent.ts";
import { GroupAgent } from "../server/state/GroupAgent.ts";
import { GroupRegistry } from "../server/state/GroupRegistry.ts";
import { Agent } from "./fixtures/agents.ts";

// Workerd-only Agent storage and scheduling are replaced with an in-memory boundary here.
// oxlint-disable-next-line anti-slop/no-module-mocking
vi.mock("agents", async () => await import("./fixtures/agents.ts"));

const EMAIL = "reader@example.com";
const CLUB = "club-1";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T00:00:00.900Z") });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One club and one account, wired to each other and to stand-ins for the rest. */
function world() {
  const down = { accounts: false, notes: false };
  const deletedImages: string[] = [];
  let clears = 0;
  const env: Env = Object.assign(Object.create(null), {
    AuthAgent: {
      getByName: () => {
        if (down.accounts) throw new Error("accounts are down");
        return account;
      },
    },
    GroupAgent: { getByName: () => club },
    GroupRegistry: {
      getByName: () => ({
        releaseGroup: () => {},
        exportState: () => ({ names: { club: CLUB }, publicIds: {} }),
      }),
    },
    BACKUPS: { put: () => {}, list: () => ({ objects: [], truncated: false }) },
    NoteAgent: {
      getByName: () => {
        if (down.notes) throw new Error("notes are down");
        return { clear: () => (clears += 1), updateMember: () => {} };
      },
    },
    IMAGES: {
      list: () => ({ objects: [], truncated: false }),
      delete: (keys: string[]) => void deletedImages.push(...keys),
    },
  });
  const context = (name: string) =>
    Object.assign(Object.create(null), { name, waitUntil: (work: Promise<void>) => work });
  const account: AuthAgent = new AuthAgent(context(EMAIL), env);
  const club: GroupAgent = new GroupAgent(context(CLUB), env);
  const user = account.devLogin(EMAIL);
  const owner = { id: user.id, email: user.email, name: user.displayName };
  return { account, club, owner, env, down, deletedImages, clears: () => clears };
}

/** The in-memory schedule under an agent, which the module mock above put there. */
function scheduler(agent: AuthAgent | GroupAgent): Agent<unknown, unknown> {
  if (!(agent instanceof Agent)) throw new Error("the agents module is not replaced");
  return agent;
}

/** Lets the next scheduled run happen, `lateMs` after it falls due. */
async function runNextAlarm(agent: AuthAgent | GroupAgent, lateMs = 20): Promise<void> {
  const due = scheduler(agent).nextAlarm();
  if (due === null) throw new Error("nothing is scheduled");
  vi.setSystemTime(Math.max(Date.now(), due + lateMs));
  await scheduler(agent).alarm();
}

it("keeps retrying a deleted club's cleanup until it succeeds", async () => {
  const { account, club, owner, down, clears } = world();
  await club.create("Club", "abc123", owner);
  await club.deleteGroup(owner.id);

  down.notes = true;
  await runNextAlarm(club);
  await runNextAlarm(club);
  expect(club.exportState().pendingDeletion).toBeDefined();

  down.notes = false;
  await runNextAlarm(club);
  expect(clears()).toBe(1);
  expect(club.exportState().pendingDeletion).toBeUndefined();
  expect(account.getGroupIds()).toEqual([]);
  expect(scheduler(club).nextAlarm()).toBeNull();
});

it("finishes a deletion whose schedule was lost at the next backup", async () => {
  const { club, owner, env, clears } = world();
  await club.create("Club", "abc123", owner);
  await club.deleteGroup(owner.id);
  await backupAll(env);
  expect(clears()).toBe(1);
  expect(club.exportState().pendingDeletion).toBeUndefined();
});

it("purges a replaced avatar on the run scheduled for it", async () => {
  const { account, owner, deletedImages } = world();
  await account.setAvatarImageId("old");
  await account.setAvatarImageId("new");
  const replacedAt = Date.now();

  await runNextAlarm(account);
  expect(deletedImages).toEqual([`avatars/${owner.id}/old`]);
  expect(Date.now() - replacedAt).toBeGreaterThan(7 * 24 * 60 * 60 * 1000 - 1000);
});

it("keeps an avatar that a restored backup brought back into use", async () => {
  const { account, deletedImages } = world();
  await account.setAvatarImageId("old");
  const backup = account.exportState();
  await account.setAvatarImageId("new");
  account.importState(backup);
  await runNextAlarm(account);
  expect(deletedImages).toEqual([]);
});

it("shows an avatar uploaded earlier in a club joined later", async () => {
  const { account, club, owner: reader } = world();
  await account.setAvatarImageId("portrait");
  const host = { id: "host", email: "host@example.com", name: "Host" };
  await club.create("Club", "abc123", host);
  const invite = club.openInvite(host.id, false);
  if (!invite.ok) throw new Error(invite.reason);
  await club.redeem(invite.token, reader);
  expect(club.memberProfile(reader.id)?.avatarImageId).toBe("portrait");
});

it("restores a member's missing avatar when they next open the club", async () => {
  const { account, club, owner } = world();
  await account.setAvatarImageId("portrait");
  await club.create("Club", "abc123", owner);
  const state = club.exportState();
  const { avatarImageId: _missing, ...member } = state.members[owner.id];
  club.importState({ ...state, members: { [owner.id]: member } });

  club.view(owner);
  await vi.waitFor(() => expect(club.memberProfile(owner.id)?.avatarImageId).toBe("portrait"));
});

it.each(["stranger", "constructor", "__proto__"])(
  "refuses a role for %s, who is not a member",
  async (memberId) => {
    const { club, owner } = world();
    await club.create("Club", "abc123", owner);
    const { members } = club.exportState();

    expect(await club.setMemberRole(owner.id, memberId, "member")).toEqual({
      ok: false,
      reason: "bad_member",
    });
    expect(club.exportState().members).toEqual(members);
  },
);

it.each(["constructor", "__proto__"])("treats %s as an unknown invite and club", async (name) => {
  const { club, owner, env } = world();
  await club.create("Club", "abc123", owner);
  const stranger = { id: "stranger", email: "stranger@example.com", name: "Stranger" };
  expect(await club.redeem(name, stranger)).toEqual({ ok: false, reason: "bad_invite" });

  const registry = new GroupRegistry(Object.assign(Object.create(null), { name: "registry" }), env);
  expect(registry.resolvePublicId(name)).toBeNull();
});
