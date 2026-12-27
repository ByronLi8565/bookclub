import { expect } from "vitest";
import { WebSocket } from "ws";
import { scenario } from "../src/scenario.ts";
import type { Identity } from "../src/surfaces/api.ts";

/** Opens a raw Agents SDK socket and reports how the worker answered: the
 *  upgrade's HTTP status. */
function probeAgent(baseUrl: string, path: string, who: Identity, send?: unknown): Promise<number> {
  const ws = new WebSocket(`${baseUrl.replace(/^http/u, "ws")}${path}`, {
    headers: { Cookie: who.cookie },
  });
  return new Promise((resolve, reject) => {
    ws.on("unexpected-response", (_request, response) => {
      resolve(response.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => {
      if (send !== undefined) ws.send(JSON.stringify(send));
      setTimeout(() => {
        ws.close();
        resolve(101);
      }, 500);
    });
    ws.on("error", reject);
  });
}

scenario(
  "Security · account, club, and registry agents are unreachable over raw agent sockets",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const victim = await api.newIdentity();
    const attacker = await api.newIdentity();
    const group = await api.createGroup(victim, "Private Club");

    for (const path of [
      `/agents/auth-agent/${encodeURIComponent(victim.user.email)}`,
      `/agents/group-agent/${group.groupId}`,
      `/agents/group-registry/global`,
    ]) {
      const status = await probeAgent(ctx.target.baseUrl, path, attacker);
      expect(status, `${path} never upgrades to an agent socket`).not.toBe(101);
    }

    const noteRoom = await probeAgent(
      ctx.target.baseUrl,
      `/agents/note-agent/${group.groupId}`,
      attacker,
    );
    expect(noteRoom, "a non-member is refused the club's note room").toBe(403);
  },
);

scenario(
  "Security · a member cannot overwrite a club's notes by pushing raw agent state",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const notes = ctx.need("notes");
    const owner = await api.newIdentity();
    const member = await api.newIdentity();
    const group = await api.createGroup(owner, "Guarded Notes Club");
    const ref = api.refFor(group);
    await api.join(member, ref, await api.inviteLink(owner, ref));

    const session = await notes.connect(group.groupId, owner);
    ctx.onCleanup(() => session.close());
    await session.addNote("source-1", "the owner's note");
    await session.waitForNotes((list) => list.some((note) => note.body === "the owner's note"));

    await probeAgent(ctx.target.baseUrl, `/agents/note-agent/${group.groupId}`, member, {
      type: "cf_agent_state",
      state: { notes: [], pendingImageDeletes: [] },
    });

    const reconnected = await notes.connect(group.groupId, owner);
    ctx.onCleanup(() => reconnected.close());
    const survived = await reconnected.waitForNotes((list) => list.length > 0);
    expect(
      survived.map((note) => note.body),
      "a client-pushed state frame never replaces the club's notes",
    ).toContain("the owner's note");
  },
);
