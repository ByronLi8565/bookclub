import { ulid } from "ulidx";
import { expect } from "vitest";
import { WebSocket } from "ws";
import { scenario } from "../src/scenario.ts";
import type { Identity } from "../src/surfaces/api.ts";
import type { Note } from "../../src/shared/types/notes.ts";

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
  "Security · a member cannot plant notes in a club by pushing raw agent state",
  {},
  async (ctx) => {
    const api = ctx.need("api");
    const notes = ctx.need("notes");
    const owner = await api.newIdentity();
    const member = await api.newIdentity();
    const group = await api.createGroup(owner, "Guarded Notes Club");
    const ref = api.refFor(group);
    await api.join(member, ref, await api.inviteLink(owner, ref));

    // A club's first reader makes the room import any notes its agent state
    // holds, so the push has to land before anyone has opened the notes.
    const forged: Note = {
      id: ulid(),
      seq: 1,
      sourceId: "source-1",
      author: { id: owner.user.id, name: owner.user.name },
      parent: null,
      body: "words the owner never wrote",
      highlights: [],
      createdAt: new Date().toISOString(),
      editedAt: null,
      deletedAt: null,
      version: 1,
    };
    const status = await probeAgent(
      ctx.target.baseUrl,
      `/agents/note-agent/${group.groupId}`,
      member,
      { type: "cf_agent_state", state: { notes: [forged], nextSeq: 2 } },
    );
    expect(status, "the member's own socket is admitted, so the push reaches the room").toBe(101);

    const session = await notes.connect(group.groupId, owner);
    ctx.onCleanup(() => session.close());
    expect(session.notes(), "a client-pushed state frame never becomes the club's notes").toEqual(
      [],
    );
  },
);
