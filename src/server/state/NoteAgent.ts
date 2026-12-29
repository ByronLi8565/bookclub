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
  type NoteState,
} from "../../shared/notes/noteState.ts";
import {
  diffNotes,
  NOTES_CHANGED,
  type NoteChanges,
  type NoteCursor,
} from "../../shared/notes/noteSync.ts";
import { withAvatar } from "../../shared/types/profiles.ts";
import type { Note } from "../../shared/types/notes.ts";
import type { Env } from "../env.ts";
import { socketIdentity } from "../auth/cookies.ts";
import { deleteImages } from "../services/images.ts";

const ulid = monotonicFactory();

export interface OnlinePeer {
  id: string;
  name: string;
  role: GroupRole;
  avatarImageId?: string;
}

/** What `onConnect` stores on each socket it admits. */
interface ConnIdentity extends Omit<OnlinePeer, "id"> {
  userId: string;
}

/** The notes as held in memory, and where their stored history stands. */
interface NoteBook {
  readonly state: NoteState;
  readonly epoch: string;
  readonly rev: number;
}

type NoteRow = { readonly note: string };

const TABLES = `
  CREATE TABLE IF NOT EXISTS note_rows (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, rev INTEGER NOT NULL, note TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS note_rows_by_rev ON note_rows (rev);
  CREATE TABLE IF NOT EXISTS note_removals (id TEXT PRIMARY KEY, rev INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS note_applied_ops (op_id TEXT PRIMARY KEY, rev INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS note_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

function withPendingDeletes(state: NoteState, imageIds: string[]): NoteState {
  const { pendingImageDeletes: _, ...rest } = state;
  return imageIds.length > 0 ? { ...rest, pendingImageDeletes: imageIds } : rest;
}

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

  private book: NoteBook | null = null;

  private get notes(): NoteState {
    return this.load().state;
  }

  private load(): NoteBook {
    if (this.book !== null) return this.book;
    this.ctx.storage.sql.exec(TABLES);
    const meta = new Map(
      this.rows<{ key: string; value: string }>("SELECT key, value FROM note_meta").map((row) => [
        row.key,
        row.value,
      ]),
    );
    const epoch = meta.get("epoch");
    this.book =
      epoch === undefined
        ? this.replaceHistory({ ...emptyNoteState(), ...this.state })
        : { epoch, rev: Number(meta.get("rev") ?? 0), state: this.storedState(meta) };
    if (this.state.notes !== undefined) this.setState({});
    return this.book;
  }

  private rows<Row extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): Row[] {
    return this.ctx.storage.sql.exec<Row>(query, ...bindings).toArray();
  }

  private storedState(meta: ReadonlyMap<string, string>): NoteState {
    const stored = {
      notes: this.rows<NoteRow>("SELECT note FROM note_rows ORDER BY seq").map(parseNote),
      nextSeq: Number(meta.get("nextSeq") ?? 1),
      appliedOpIds: this.rows<{ op_id: string }>(
        "SELECT op_id FROM note_applied_ops ORDER BY rowid",
      ).map((row) => row.op_id),
    };
    // SAFETY: only `putMeta` stores this key, always as a JSON array of image ids.
    const pending = JSON.parse(meta.get("pendingImageDeletes") ?? "[]") as string[];
    return withPendingDeletes(stored, pending);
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
      this.putAppliedOps(state.appliedOpIds ?? [], book.rev);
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

  private putAppliedOps(opIds: string[], rev: number): void {
    for (const opId of opIds) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO note_applied_ops (op_id, rev) VALUES (?, ?)",
        opId,
        rev,
      );
    }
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
      this.putAppliedOps(appliedOpIds, written.rev);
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
    this.requireAdmitted();
    const book = this.load();
    if (cursor === null || cursor.epoch !== book.epoch || cursor.rev > book.rev) {
      return this.everything(book);
    }
    const since = cursor.rev;
    return {
      epoch: book.epoch,
      baseRev: since,
      rev: book.rev,
      notes: this.rows<NoteRow>("SELECT note FROM note_rows WHERE rev > ? ORDER BY seq", since).map(
        parseNote,
      ),
      removedIds: this.rows<{ id: string }>(
        "SELECT id FROM note_removals WHERE rev > ?",
        since,
      ).map((row) => row.id),
      appliedOpIds: this.rows<{ op_id: string }>(
        "SELECT op_id FROM note_applied_ops WHERE rev > ? ORDER BY rowid",
        since,
      ).map((row) => row.op_id),
      nextSeq: book.state.nextSeq,
    };
  }

  private async commit(next: NoteState, forcedImageDeletes: string[] = []): Promise<void> {
    const current = this.notes;
    const pending = [
      ...new Set([
        ...(current.pendingImageDeletes ?? []),
        ...unreferencedImageIds(current.notes, next.notes),
        ...forcedImageDeletes,
      ]),
    ];
    this.write(withPendingDeletes(next, pending));
    if (pending.length === 0) return;

    await deleteImages(this.env, this.name, pending);
    const deleted = new Set(pending);
    const after = this.notes;
    const remaining = (after.pendingImageDeletes ?? []).filter((id) => !deleted.has(id));
    this.write(withPendingDeletes(after, remaining));
  }

  async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    const me = await socketIdentity(ctx.request, this.env);
    if (!me) return connection.close(1008, "unauthenticated");
    const profile = await this.currentMember(me.id);
    if (!profile) return connection.close(1008, "forbidden");
    const { name, role, avatarImageId } = profile;
    connection.setState(withAvatar({ userId: me.id, name, role }, avatarImageId));
    this.broadcastPresence();
  }

  onClose(connection: Connection): void {
    this.broadcastPresence(connection.id);
  }

  private broadcastPresence(excludeId?: string): void {
    const seen = new Map<string, OnlinePeer>();
    for (const conn of this.getConnections<ConnIdentity>()) {
      if (conn.id === excludeId) continue;
      if (!conn.state?.userId) continue;
      const { userId, name, role, avatarImageId } = conn.state;
      seen.set(userId, withAvatar({ id: userId, name, role }, avatarImageId));
    }
    this.broadcast(JSON.stringify({ type: "presence", users: [...seen.values()] }));
  }

  /** The identity behind the current call, refused unless `onConnect` admitted its socket. */
  private requireAdmitted(): ConnIdentity {
    const { connection } = getCurrentAgent<NoteAgent>();
    // SAFETY: `onConnect` stores ConnIdentity on every connection it admits, and nothing else.
    const identity = connection?.state as ConnIdentity | null | undefined;
    if (!identity?.userId) throw new Error("not admitted");
    return identity;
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
    const { userId } = this.requireAdmitted();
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
            : { ...note, body, editedAt: new Date().toISOString(), version: note.version + 1 };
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
    const outdated = (note: Note) => note.author.id === userId && note.author.name !== name;
    if (held.notes.some(outdated)) {
      this.write({
        ...held,
        notes: held.notes.map((note) =>
          outdated(note) ? { ...note, author: { ...note.author, name } } : note,
        ),
      });
    }
    for (const connection of this.getConnections<ConnIdentity>()) {
      if (connection.state?.userId === userId) {
        connection.setState(withAvatar({ userId, name, role }, avatarImageId));
      }
    }
    this.broadcastPresence();
  }
}

function parseNote(row: NoteRow): Note {
  // SAFETY: `putNote` is the only writer of this column, and it stores a Note as JSON.
  return JSON.parse(row.note) as Note;
}
