import {
  callable,
  type Connection,
  type ConnectionContext,
  getAgentByName,
  getCurrentAgent,
} from "agents";
import { monotonicFactory } from "ulidx";
import { ServerOwnedAgent } from "./serverOwnedAgent.ts";
import { NoteRejectionReason, type ApplyOpsResult, type NoteOp } from "../../shared/types/notes.ts";
import type { GroupRole, RosterEntry } from "../../shared/types/groups.ts";
import { GroupAction, permits } from "../../shared/groupPermissions.ts";
import {
  noteImageIds,
  removeNoteImageReferences,
  unreferencedImageIds,
} from "../../shared/notes/images.ts";
import {
  applyOperations,
  emptyNoteState,
  removeSourceNotes,
  type NoteStamp,
  type NoteState,
} from "../../shared/notes/noteState.ts";
import type { Env } from "../env.ts";
import { socketIdentity } from "../auth/cookies.ts";
import { deleteImages } from "../services/images.ts";
export type { NoteState } from "../../shared/notes/noteState.ts";

const ulid = monotonicFactory();

export interface ConnIdentity {
  userId: string;
  name: string;
  role: GroupRole;
  avatarImageId?: string;
}

export interface OnlinePeer {
  id: string;
  name: string;
  role: GroupRole;
  avatarImageId?: string;
}

export class NoteAgent extends ServerOwnedAgent<Env, NoteState> {
  initialState: NoteState = emptyNoteState();

  private stamp: NoteStamp = { id: () => ulid(), now: () => new Date().toISOString() };

  private async commit(next: NoteState, forcedImageDeletes: string[] = []): Promise<void> {
    const removed = [
      ...new Set([...unreferencedImageIds(this.state.notes, next.notes), ...forcedImageDeletes]),
    ];
    const pending = [...new Set([...(this.state.pendingImageDeletes ?? []), ...removed])];
    this.setState(pending.length > 0 ? { ...next, pendingImageDeletes: pending } : next);
    if (pending.length === 0) return;

    await deleteImages(this.env, this.name, pending);
    const deleted = new Set(pending);
    const remaining = (this.state.pendingImageDeletes ?? []).filter((id) => !deleted.has(id));
    if (remaining.length > 0) {
      this.setState({ ...this.state, pendingImageDeletes: remaining });
    } else {
      const { pendingImageDeletes: _, ...state } = this.state;
      this.setState(state);
    }
  }

  async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    const me = await socketIdentity(ctx.request, this.env);
    if (!me) return connection.close(1008, "unauthenticated");
    const group = await getAgentByName(this.env.GroupAgent, this.name);
    const profile = await group.memberProfile(me.id);
    if (!profile) return connection.close(1008, "forbidden");
    const identity = {
      userId: me.id,
      name: profile.name,
      role: profile.role,
    } satisfies ConnIdentity;
    connection.setState(
      profile.avatarImageId ? { ...identity, avatarImageId: profile.avatarImageId } : identity,
    );
    this.broadcastPresence();
  }

  onClose(connection: Connection): void {
    this.broadcastPresence(connection.id);
  }

  private broadcastPresence(excludeId?: string): void {
    const seen = new Map<string, OnlinePeer>();
    for (const conn of this.getConnections<ConnIdentity>()) {
      if (conn.id === excludeId) continue;
      const s = conn.state;
      if (s?.userId) {
        const peer = { id: s.userId, name: s.name, role: s.role } satisfies OnlinePeer;
        seen.set(s.userId, s.avatarImageId ? { ...peer, avatarImageId: s.avatarImageId } : peer);
      }
    }
    this.broadcast(JSON.stringify({ type: "presence", users: [...seen.values()] }));
  }

  private get me(): ConnIdentity {
    const { connection } = getCurrentAgent<NoteAgent>();
    if (!connection) throw new Error("note mutation outside a connection");
    // SAFETY: every accepted websocket connection stores ConnIdentity as its state.
    return connection.state as ConnIdentity;
  }

  // The local-first write path: a batch of client-authored ops is folded into
  // authoritative state idempotently, in order. Author identity comes from the
  // connection (never the payload), so a replayed queue cannot be misattributed.
  // Returns which ops stuck and which were refused, so the client can prune its
  // pending queue and surface conflicts without ever silently losing authored
  // content. Reads `this.state` only after the authorization round-trip, and
  // folds and commits synchronously from there, so concurrent batches never
  // fold over a stale snapshot.
  @callable()
  async applyOperations(ops: NoteOp[]): Promise<ApplyOpsResult> {
    const { userId } = this.me;
    const member = await this.currentMember(userId);
    if (member === null || !permits(member.role, GroupAction.CreateNote)) {
      return {
        appliedOpIds: [],
        rejectedOps: ops.map((op) => ({ opId: op.opId, reason: NoteRejectionReason.Forbidden })),
      };
    }
    const result = applyOperations(this.state, ops, {
      author: { id: userId, name: member.name },
      isOwner: permits(member.role, GroupAction.ModerateNotes),
    });
    await this.commit(result.state);
    return { appliedOpIds: result.appliedOpIds, rejectedOps: result.rejectedOps };
  }

  // The connection's role is a projection for presence. Writes are authorized
  // against the Group Control Plane itself, so a demotion whose projection is
  // still retrying, a connect that raced a role change, or a deleted club never
  // leaves an open socket holding write access it no longer has.
  private async currentMember(userId: string): Promise<RosterEntry | null> {
    const group = await getAgentByName(this.env.GroupAgent, this.name);
    return await group.memberProfile(userId);
  }

  exportState(): NoteState {
    return this.state;
  }

  referencesImage(imageId: string): boolean {
    return this.state.notes.some((note) => noteImageIds(note.body).has(imageId));
  }

  async deleteImage(imageId: string): Promise<void> {
    await this.commit(
      {
        ...this.state,
        notes: this.state.notes.map((note) => {
          const body = removeNoteImageReferences(note.body, imageId);
          return body === note.body
            ? note
            : { ...note, body, editedAt: this.stamp.now(), version: note.version + 1 };
        }),
      },
      [imageId],
    );
  }

  importState(state: NoteState): void {
    this.setState(state);
  }

  async removeSource(sourceId: string): Promise<void> {
    await this.commit(removeSourceNotes(this.state, sourceId));
  }

  clear(): void {
    this.setState(emptyNoteState());
  }

  updateMember(userId: string, name: string, role: GroupRole, avatarImageId?: string): void {
    const needsNoteUpdate = this.state.notes.some(
      (note) => note.author.id === userId && note.author.name !== name,
    );
    if (needsNoteUpdate) {
      this.setState({
        ...this.state,
        notes: this.state.notes.map((note) =>
          note.author.id === userId ? { ...note, author: { ...note.author, name } } : note,
        ),
      });
    }
    for (const connection of this.getConnections<ConnIdentity>()) {
      if (connection.state?.userId === userId) {
        const { avatarImageId: _oldAvatar, ...current } = connection.state;
        const next = { ...current, name, role };
        connection.setState(avatarImageId ? { ...next, avatarImageId } : next);
      }
    }
    this.broadcastPresence();
  }
}
