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
  APPLIED_OP_RING,
  applyOperations,
  emptyNoteState,
  removeSourceNotes,
  type NoteStamp,
  type NoteState,
} from "../../shared/notes/noteState.ts";
import {
  diffNotes,
  NOTES_CHANGED,
  type NoteChanges,
  type NoteCursor,
} from "../../shared/notes/noteSync.ts";
import type { Note } from "../../shared/types/notes.ts";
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

/** The notes as held in memory, and where their stored history stands. */
interface NoteBook {
  readonly state: NoteState;
  readonly epoch: string;
  readonly rev: number;
}

type NoteRow = { readonly note: string };

/**
 * The notes live one row per note, each stamped with the revision that last
 * changed it, so a commit writes and broadcasts only what it changed and a
 * reader catches up with only what it missed. Kept as one Agent state value
 * instead, every edit rewrote and resent the club's whole history, and SQLite
 * refuses a value over 2 MB, which a busy club passes.
 *
 * The Agent's own state holds nothing now. Clubs from before the rows keep
 * their notes there until first loaded, which moves them.
 */
export class NoteAgent extends ServerOwnedAgent<Env, Partial<NoteState>> {
  initialState: Partial<NoteState> = {};

  private stamp: NoteStamp = { id: () => ulid(), now: () => new Date().toISOString() };

  private book: NoteBook | null = null;

  private get notes(): NoteState {
    return this.load().state;
  }

  private load(): NoteBook {
    if (this.book !== null) return this.book;
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS note_rows (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, rev INTEGER NOT NULL, note TEXT NOT NULL)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS note_rows_by_rev ON note_rows (rev)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS note_removals (id TEXT PRIMARY KEY, rev INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS note_applied_ops (op_id TEXT PRIMARY KEY, rev INTEGER NOT NULL)",
    );
    sql.exec("CREATE TABLE IF NOT EXISTS note_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const meta = new Map(
      sql
        .exec<{ key: string; value: string }>("SELECT key, value FROM note_meta")
        .toArray()
        .map((row) => [row.key, row.value]),
    );
    const epoch = meta.get("epoch");
    this.book =
      epoch === undefined
        ? this.replaceHistory(this.legacyState())
        : { epoch, rev: Number(meta.get("rev") ?? 0), state: this.storedState(meta) };
    if (this.state.notes !== undefined) this.setState({});
    return this.book;
  }

  private storedState(meta: ReadonlyMap<string, string>): NoteState {
    const sql = this.ctx.storage.sql;
    const stored: NoteState = {
      notes: sql.exec<NoteRow>("SELECT note FROM note_rows ORDER BY seq").toArray().map(parseNote),
      nextSeq: Number(meta.get("nextSeq") ?? 1),
      appliedOpIds: sql
        .exec<{ op_id: string }>("SELECT op_id FROM note_applied_ops ORDER BY rowid")
        .toArray()
        .map((row) => row.op_id),
    };
    const pending = meta.get("pendingImageDeletes");
    // SAFETY: only `putMeta` stores this key, always as a JSON array of image ids.
    const pendingImageDeletes = pending === undefined ? [] : (JSON.parse(pending) as string[]);
    return pendingImageDeletes.length > 0 ? { ...stored, pendingImageDeletes } : stored;
  }

  private legacyState(): NoteState {
    const legacy = this.state;
    return {
      ...emptyNoteState(),
      ...legacy,
      notes: legacy.notes ?? [],
      nextSeq: legacy.nextSeq ?? 1,
      appliedOpIds: legacy.appliedOpIds ?? [],
    };
  }

  /** Starts a new history holding `state`. Readers on the old one start over. */
  private replaceHistory(state: NoteState): NoteBook {
    const book: NoteBook = { state, epoch: ulid(), rev: 1 };
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM note_rows");
      sql.exec("DELETE FROM note_removals");
      sql.exec("DELETE FROM note_applied_ops");
      for (const note of state.notes) this.putNote(note, book.rev);
      for (const opId of state.appliedOpIds ?? []) {
        sql.exec(
          "INSERT OR IGNORE INTO note_applied_ops (op_id, rev) VALUES (?, ?)",
          opId,
          book.rev,
        );
      }
      this.putMeta(book);
    });
    return book;
  }

  private putNote(note: Note, rev: number): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO note_rows (id, seq, rev, note) VALUES (?, ?, ?, ?)",
      note.id,
      note.seq,
      rev,
      JSON.stringify(note),
    );
  }

  private putMeta(book: NoteBook): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO note_meta (key, value) VALUES ('epoch', ?), ('rev', ?), ('nextSeq', ?), ('pendingImageDeletes', ?)",
      book.epoch,
      String(book.rev),
      String(book.state.nextSeq),
      JSON.stringify(book.state.pendingImageDeletes ?? []),
    );
  }

  /** Stores what `next` changed and sends exactly that to every reader. */
  private write(next: NoteState): void {
    const book = this.load();
    const { changed, removedIds } = diffNotes(book.state.notes, next.notes);
    const known = new Set(book.state.appliedOpIds ?? []);
    const appliedOpIds = (next.appliedOpIds ?? []).filter((id) => !known.has(id));
    const moved =
      changed.length > 0 ||
      removedIds.length > 0 ||
      appliedOpIds.length > 0 ||
      next.nextSeq !== book.state.nextSeq;
    const written: NoteBook = { ...book, state: next, rev: moved ? book.rev + 1 : book.rev };
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const note of changed) {
        this.putNote(note, written.rev);
        sql.exec("DELETE FROM note_removals WHERE id = ?", note.id);
      }
      for (const id of removedIds) {
        sql.exec("DELETE FROM note_rows WHERE id = ?", id);
        sql.exec("INSERT OR REPLACE INTO note_removals (id, rev) VALUES (?, ?)", id, written.rev);
      }
      for (const opId of appliedOpIds) {
        sql.exec(
          "INSERT OR IGNORE INTO note_applied_ops (op_id, rev) VALUES (?, ?)",
          opId,
          written.rev,
        );
      }
      if (appliedOpIds.length > 0) {
        sql.exec(
          "DELETE FROM note_applied_ops WHERE rowid NOT IN (SELECT rowid FROM note_applied_ops ORDER BY rowid DESC LIMIT ?)",
          APPLIED_OP_RING,
        );
      }
      this.putMeta(written);
    });
    this.book = written;
    if (!moved) return;
    this.broadcastChanges({
      epoch: written.epoch,
      baseRev: book.rev,
      rev: written.rev,
      notes: changed,
      removedIds,
      appliedOpIds,
      nextSeq: next.nextSeq,
    });
  }

  /** Only to readers `onConnect` has admitted: a socket still being checked
   *  may yet turn out not to be a member. */
  private broadcastChanges(changes: NoteChanges): void {
    const unadmitted = [...this.getConnections<ConnIdentity>()]
      .filter((connection) => !connection.state?.userId)
      .map((connection) => connection.id);
    this.broadcast(JSON.stringify({ type: NOTES_CHANGED, changes }), unadmitted);
  }

  private everything(book: NoteBook): NoteChanges {
    return {
      epoch: book.epoch,
      baseRev: null,
      rev: book.rev,
      notes: book.state.notes,
      removedIds: [],
      appliedOpIds: book.state.appliedOpIds ?? [],
      nextSeq: book.state.nextSeq,
    };
  }

  /**
   * What a reader at `cursor` is missing: the notes changed since, the ones
   * removed since, and the ops applied since. A reader with no copy, or a copy
   * of another history, gets the whole history.
   */
  @callable()
  syncNotes(cursor: NoteCursor | null): NoteChanges {
    const { connection } = getCurrentAgent<NoteAgent>();
    // SAFETY: `onConnect` stores ConnIdentity on every connection it admits, and nothing else.
    if (!(connection?.state as ConnIdentity | null)?.userId) throw new Error("not admitted");
    const book = this.load();
    if (cursor === null || cursor.epoch !== book.epoch || cursor.rev > book.rev) {
      return this.everything(book);
    }
    const since = cursor.rev;
    const sql = this.ctx.storage.sql;
    return {
      epoch: book.epoch,
      baseRev: since,
      rev: book.rev,
      notes: sql
        .exec<NoteRow>("SELECT note FROM note_rows WHERE rev > ? ORDER BY seq", since)
        .toArray()
        .map(parseNote),
      removedIds: sql
        .exec<{ id: string }>("SELECT id FROM note_removals WHERE rev > ?", since)
        .toArray()
        .map((row) => row.id),
      appliedOpIds: sql
        .exec<{ op_id: string }>(
          "SELECT op_id FROM note_applied_ops WHERE rev > ? ORDER BY rowid",
          since,
        )
        .toArray()
        .map((row) => row.op_id),
      nextSeq: book.state.nextSeq,
    };
  }

  private async commit(next: NoteState, forcedImageDeletes: string[] = []): Promise<void> {
    const current = this.notes;
    const removed = [
      ...new Set([...unreferencedImageIds(current.notes, next.notes), ...forcedImageDeletes]),
    ];
    const pending = [...new Set([...(current.pendingImageDeletes ?? []), ...removed])];
    const { pendingImageDeletes: _, ...rest } = next;
    this.write(pending.length > 0 ? { ...rest, pendingImageDeletes: pending } : rest);
    if (pending.length === 0) return;

    await deleteImages(this.env, this.name, pending);
    const deleted = new Set(pending);
    const after = this.notes;
    const remaining = (after.pendingImageDeletes ?? []).filter((id) => !deleted.has(id));
    const { pendingImageDeletes: __, ...settled } = after;
    this.write(remaining.length > 0 ? { ...settled, pendingImageDeletes: remaining } : settled);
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
  // content. Reads the notes only after the authorization round-trip, and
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
    const result = applyOperations(this.notes, ops, {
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
    return this.notes;
  }

  referencesImage(imageId: string): boolean {
    return this.notes.notes.some((note) => noteImageIds(note.body).has(imageId));
  }

  async deleteImage(imageId: string): Promise<void> {
    const current = this.notes;
    await this.commit(
      {
        ...current,
        notes: current.notes.map((note) => {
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
    this.load();
    this.book = this.replaceHistory(state);
    this.broadcastChanges(this.everything(this.book));
  }

  async removeSource(sourceId: string): Promise<void> {
    await this.commit(removeSourceNotes(this.notes, sourceId));
  }

  clear(): void {
    this.importState(emptyNoteState());
  }

  updateMember(userId: string, name: string, role: GroupRole, avatarImageId?: string): void {
    const held = this.notes;
    const needsNoteUpdate = held.notes.some(
      (note) => note.author.id === userId && note.author.name !== name,
    );
    if (needsNoteUpdate) {
      this.write({
        ...held,
        notes: held.notes.map((note) =>
          note.author.id === userId && note.author.name !== name
            ? { ...note, author: { ...note.author, name } }
            : note,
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

function parseNote(row: NoteRow): Note {
  // SAFETY: `putNote` is the only writer of this column, and it stores a Note as JSON.
  return JSON.parse(row.note) as Note;
}
