import { once } from "node:events";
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

export type NoteSession = Awaited<ReturnType<typeof openSession>>;

interface ServerMessage {
  type?: string;
  changes?: NoteChanges;
  users?: OnlinePeer[];
  id?: string;
  success?: boolean;
  result?: unknown;
  error?: string;
}

export function makeNotesSurface(baseUrl: string) {
  const wsBase = baseUrl.replace(/^http/u, "ws");
  return {
    /** Opens an authenticated NoteAgent socket for `who` on the group's internal id. */
    connect: (groupId: string, who: Identity) => openSession(wsBase, groupId, who),
  };
}

async function openSession(wsBase: string, groupId: string, who: Identity) {
  const url = `${wsBase}/agents/note-agent/${groupId}?_pk=${crypto.randomUUID()}`;
  const ws = new WebSocket(url, { headers: { Cookie: who.cookie } });

  let state: NoteState | null = null;
  let cursor: NoteCursor | null = null;
  const broadcasts: NoteChanges[] = [];
  let presence: OnlinePeer[] = [];
  const waiters = new Set<() => void>();
  const pending = new Map<string, (answer: ServerMessage) => void>();
  const notify = (): void => {
    for (const waiter of waiters) waiter();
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
      case "rpc":
        pending.get(msg.id ?? "")?.(msg);
        break;
    }
    notify();
  });

  /** `promise`, or a failure naming `label` once the default timeout has passed. */
  const within = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${DEFAULT_TIMEOUT}ms waiting for ${label}`)),
        DEFAULT_TIMEOUT,
      );
    });
    try {
      return await Promise.race([promise, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  };

  const wait = <T>(read: () => T, predicate: (value: T) => boolean, label: string): Promise<T> =>
    within(
      new Promise<T>((resolve) => {
        const check = (): void => {
          const value = read();
          if (!predicate(value)) return;
          waiters.delete(check);
          resolve(value);
        };
        waiters.add(check);
        check();
      }),
      label,
    );

  const call = async <T>(method: string, args: unknown[]): Promise<T> => {
    const id = crypto.randomUUID();
    const answered = new Promise<ServerMessage>((resolve) => {
      pending.set(id, resolve);
    });
    ws.send(JSON.stringify({ type: "rpc", id, method, args }));
    const answer = await within(answered, `rpc ${method}`);
    if (!answer.success) throw new Error(answer.error ?? `rpc ${method} failed`);
    // SAFETY: each caller names the answer its NoteAgent method gives.
    return answer.result as T;
  };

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

  const session = {
    /** The club's notes as this socket has them so far. */
    notes: (): Note[] => state?.notes ?? [],
    /** Every change the server broadcast to this socket, oldest first. */
    broadcasts: () => broadcasts,

    /** Authors a note via the durable op path; resolves with the server's ack. */
    async addNote(sourceId: string, body: string, highlights: Highlight[] = []) {
      const noteId = ulid();
      const opId = ulid();
      const createdAt = new Date().toISOString();
      const result = await session.applyOperations([
        { opId, kind: "add", noteId, sourceId, body, highlights, createdAt },
      ]);
      return { noteId, opId, result };
    },

    applyOperations: (ops: NoteOp[]) => call<ApplyOpsResult>("applyOperations", [ops]),

    waitForNotes: (predicate: (notes: Note[]) => boolean, { label = "notes" } = {}) =>
      wait(session.notes, predicate, label),

    /** Resolves with one note once it is in the snapshot and satisfies `until`. */
    async waitForNote(
      noteId: string,
      { label, until = () => true }: { label?: string; until?: (note: Note) => boolean } = {},
    ): Promise<Note> {
      const isMatch = (note: Note) => note.id === noteId && until(note);
      return (await session.waitForNotes((all) => all.some(isMatch), { label })).find(isMatch)!;
    },

    waitForPresence: (predicate: (peers: OnlinePeer[]) => boolean, { label = "presence" } = {}) =>
      wait(() => presence, predicate, label),

    close: () => ws.close(),
  };

  await within(once(ws, "open"), "the note socket to open");
  // The server admits a socket before it answers the upgrade, so only the notes
  // are left to fetch before callers see a ready session.
  await catchUp();
  return session;
}
