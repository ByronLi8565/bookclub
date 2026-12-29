import { WebSocket } from "ws";
import { ulid } from "ulidx";
import type { ApplyOpsResult, Highlight, Note, NoteOp } from "../../../src/shared/types/notes.ts";
import type { NoteState } from "../../../src/shared/notes/noteState.ts";
import {
  applyNoteChanges,
  NOTES_CHANGED,
  type NoteChanges,
  type NoteCursor,
} from "../../../src/shared/notes/noteSync.ts";
import type { OnlinePeer } from "../../../src/server/state/NoteAgent.ts";
import type { Identity } from "./api.ts";

const DEFAULT_TIMEOUT = 15_000;

export interface NotesSurface {
  /** Open an authenticated NoteAgent socket for `who` on the group's internal id. */
  connect(groupId: string, who: Identity): Promise<NoteSession>;
}

export interface NoteSession {
  /** Latest authoritative notes snapshot broadcast by the server. */
  notes(): Note[];
  /** Every change the server broadcast to this socket, oldest first. */
  broadcasts(): NoteChanges[];
  /** Author a note via the durable op path; resolves with the server's ack. */
  addNote(sourceId: string, body: string, highlights?: Highlight[]): Promise<AddedNote>;
  /** Send a raw batch of ops (edit/remove/reply/rebind) and get the ack. */
  applyOperations(ops: NoteOp[]): Promise<ApplyOpsResult>;
  /** Resolve once the notes snapshot satisfies `predicate` (or reject on timeout). */
  waitForNotes(predicate: (notes: Note[]) => boolean, opts?: { label?: string }): Promise<Note[]>;
  /** Resolve with one note once it is in the snapshot and satisfies `until`. */
  waitForNote(
    noteId: string,
    opts?: { label?: string; until?: (note: Note) => boolean },
  ): Promise<Note>;
  /** Resolve once presence satisfies `predicate` (or reject on timeout). */
  waitForPresence(
    predicate: (peers: OnlinePeer[]) => boolean,
    opts?: { label?: string },
  ): Promise<OnlinePeer[]>;
  close(): void;
}

export interface AddedNote {
  readonly noteId: string;
  readonly opId: string;
  readonly result: ApplyOpsResult;
}

interface ServerMessage {
  type?: string;
  changes?: NoteChanges;
  users?: OnlinePeer[];
  id?: string;
  success?: boolean;
  result?: unknown;
  error?: string;
}

export function makeNotesSurface(baseUrl: string): NotesSurface {
  const wsBase = baseUrl.replace(/^http/u, "ws");
  return {
    connect(groupId, who) {
      return openSession(wsBase, groupId, who);
    },
  };
}

function openSession(wsBase: string, groupId: string, who: Identity): Promise<NoteSession> {
  const url = `${wsBase}/agents/note-agent/${groupId}?_pk=${crypto.randomUUID()}`;
  const ws = new WebSocket(url, { headers: { Cookie: who.cookie } });

  let state: NoteState | null = null;
  let cursor: NoteCursor | null = null;
  const broadcasts: NoteChanges[] = [];
  let presence: OnlinePeer[] = [];
  const waiters = new Set<() => void>();
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const notify = (): void => {
    for (const w of waiters) w();
  };

  ws.on("message", (data: Buffer | string) => {
    // SAFETY: NoteAgent sends JSON messages conforming to the shared ServerMessage protocol.
    const msg = JSON.parse(data.toString()) as ServerMessage;
    switch (msg.type) {
      case NOTES_CHANGED:
        if (msg.changes) {
          broadcasts.push(msg.changes);
          ingest(msg.changes);
        }
        break;
      case "presence":
        if (msg.users) presence = msg.users;
        break;
      case "rpc": {
        const call = msg.id ? pending.get(msg.id) : undefined;
        if (!call || !msg.id) break;
        pending.delete(msg.id);
        if (msg.success) call.resolve(msg.result);
        else call.reject(new Error(msg.error ?? "rpc failed"));
        break;
      }
    }
    notify();
  });

  const wait = <T>(getter: () => T, predicate: (value: T) => boolean, label: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`timed out after ${DEFAULT_TIMEOUT}ms waiting for ${label}`));
      }, DEFAULT_TIMEOUT);
      const check = (): void => {
        if (!predicate(getter())) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(getter());
      };
      waiters.add(check);
      check();
    });

  const call = <T>(method: string, args: unknown[]): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`rpc ${method} timed out after ${DEFAULT_TIMEOUT}ms`));
      }, DEFAULT_TIMEOUT);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          // SAFETY: the predicate above narrows this awaited protocol message to T at runtime.
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ type: "rpc", id, method, args }));
    });

  // The surface keeps its copy the way the app does: changes fold into it, and
  // a missed change is caught up from the server.
  function ingest(changes: NoteChanges): void {
    const outcome = applyNoteChanges(state ?? { notes: [], nextSeq: 1 }, cursor, changes);
    if (outcome.kind === "applied") {
      state = outcome.state;
      cursor = outcome.cursor;
    } else if (outcome.kind === "gap") {
      void catchUp();
    }
  }

  async function catchUp(): Promise<void> {
    ingest(await call<NoteChanges>("syncNotes", [cursor]));
    notify();
  }

  const session: NoteSession = {
    notes: () => state?.notes ?? [],
    broadcasts: () => broadcasts,

    async addNote(sourceId, body, highlights = []) {
      const noteId = ulid();
      const opId = ulid();
      const op: NoteOp = {
        opId,
        kind: "add",
        noteId,
        sourceId,
        body,
        highlights,
        createdAt: new Date().toISOString(),
      };
      const result = await call<ApplyOpsResult>("applyOperations", [[op]]);
      return { noteId, opId, result };
    },

    applyOperations: (ops) => call<ApplyOpsResult>("applyOperations", [ops]),

    waitForNotes: (predicate, opts = {}) =>
      wait(() => state?.notes ?? [], predicate, opts.label ?? "notes"),

    async waitForNote(noteId, { label, until = () => true } = {}) {
      const isMatch = (note: Note) => note.id === noteId && until(note);
      return (await session.waitForNotes((all) => all.some(isMatch), { label })).find(isMatch)!;
    },

    waitForPresence: (predicate, opts = {}) =>
      wait(() => presence, predicate, opts.label ?? "presence"),

    close: () => ws.close(),
  };

  return new Promise<NoteSession>((resolve, reject) => {
    const openTimer = setTimeout(
      () => reject(new Error("websocket open timed out")),
      DEFAULT_TIMEOUT,
    );
    ws.on("open", () => {
      // The server admits a socket before it answers the upgrade, so only the
      // notes are left to fetch before callers see a ready session.
      void catchUp()
        .then(() => resolve(session), reject)
        .finally(() => clearTimeout(openTimer));
    });
    ws.on("error", (err) => {
      clearTimeout(openTimer);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}
