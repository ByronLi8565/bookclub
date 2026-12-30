import { disk } from "../fixtures/notesDisk.ts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acquireNoteAgent } from "../../client/foldkit/resources/noteAgent.ts";
import { addNoteOp } from "../../client/logic/notes/noteOps.ts";
import { applyOperations, emptyNoteState } from "../../shared/notes/noteState.ts";
import { NOTES_CHANGED, type NoteChanges, type NoteCursor } from "../../shared/notes/noteSync.ts";
import type { NoteOp } from "../../shared/types/notes.ts";
import { everything, makeStored } from "../fixtures/notes.ts";

const sockets: FakeWebSocket[] = [];

/** The network, driven by hand: a test decides when a socket opens and what the server says. */
class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  readonly applied: NoteOp[][] = [];
  readonly asked: (NoteCursor | null)[] = [];
  changesSince: ((cursor: NoteCursor | null) => NoteChanges) | null = null;

  constructor() {
    super();
    sockets.push(this);
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
  receive(message: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  broadcast(changes: NoteChanges) {
    this.receive({ type: NOTES_CHANGED, changes });
  }
  send(data: string) {
    const { id, method, args } = JSON.parse(data);
    const answer = (result: unknown) => this.receive({ type: "rpc", id, success: true, result });
    if (method === "applyOperations") {
      const ops: NoteOp[] = args[0];
      this.applied.push(ops);
      answer({ appliedOpIds: ops.map((op) => op.opId), rejectedOps: [] });
    } else {
      this.asked.push(args[0]);
      if (this.changesSince) answer(this.changesSince(args[0]));
    }
  }
}

const author = { id: "reader-1", name: "Reader One" };

/** Runs `use` while the reader is in the club, then leaves it. */
const inClub = <A>(
  use: (
    socket: FakeWebSocket,
    write: (op: NoteOp) => Promise<void>,
    shown: () => Promise<string[]>,
  ) => Promise<A>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        acquireNoteAgent({ groupId: "club-alpha", author, isOwner: false }),
        ({ enqueue, events }) =>
          Effect.promise(async () => {
            await vi.waitFor(() => expect(sockets).not.toHaveLength(0));
            return use(
              sockets.at(-1)!,
              (op) => Effect.runPromise(enqueue(op)),
              async () => {
                const drained = await Effect.runPromise(Queue.takeAll(events));
                const last = drained.findLast((event) => event._tag === "ChangedNotes");
                return last?.notes.map((note) => note.body) ?? [];
              },
            );
          }),
      ),
    ),
  );

/** The notes a club holds once this reader's `ops` have landed. */
const stateAfter = (ops: NoteOp[], from = emptyNoteState()) =>
  applyOperations(from, ops, { author, isOwner: false }).state;

beforeEach(() => {
  disk.clear();
  sockets.length = 0;
  vi.stubGlobal("window", { location: { host: "localhost" } });
  vi.stubGlobal("WebSocket", FakeWebSocket);
});
afterEach(() => vi.unstubAllGlobals());

it("opens on the stored notes with no connection, and sends what waited once there is one", async () => {
  const offline = addNoteOp("source-1", "written on the train", []);
  disk.set("club-alpha", makeStored(author.id, { pendingOps: [offline] }));

  await inClub(async (socket, write, shown) => {
    expect(await shown()).toEqual(["written on the train"]);
    const second = addNoteOp("source-1", "still offline", []);
    await write(second);
    expect(socket.applied).toEqual([]);

    socket.open();
    await vi.waitFor(() => expect(socket.applied).toEqual([[offline, second]]));
  });
});

it("asks only for what changed since the copy on disk, and again when it missed a change", async () => {
  const kept = stateAfter([addNoteOp("source-1", "kept", [])]);
  const later = stateAfter([addNoteOp("source-1", "written while away", [])], kept);
  disk.set(
    "club-alpha",
    makeStored(author.id, { snapshot: kept, cursor: { epoch: "history-1", rev: 7 } }),
  );

  await inClub(async (socket, _write, shown) => {
    socket.changesSince = (cursor) => ({
      ...everything(later, 8),
      baseRev: cursor!.rev,
      notes: later.notes.slice(1),
    });
    socket.open();
    await vi.waitFor(async () => expect(await shown()).toEqual(["kept", "written while away"]));

    // Revision 10 builds on 9, which never arrived.
    socket.broadcast({ ...everything(later, 10), baseRev: 9, notes: [] });
    await vi.waitFor(() => expect(socket.asked.map((cursor) => cursor?.rev)).toEqual([7, 8]));
  });
});

it("saves what is due when it is released, and never over the next connection's notes", async () => {
  const theirs = everything(stateAfter([addNoteOp("source-1", "theirs", [])]));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await inClub((socket) => {
      socket.open();
      socket.broadcast(theirs);
      return Promise.resolve();
    });
    expect([...disk.values()], "the change due to be saved is on disk").toMatchObject([
      { snapshot: { notes: [{ body: "theirs" }] } },
    ]);

    const offline = addNoteOp("source-1", "written offline", []);
    await inClub((_socket, write) => write(offline));
    sockets[0]!.broadcast({ ...theirs, rev: 9 });
    await vi.advanceTimersByTimeAsync(5000);
    expect([...disk.values()]).toMatchObject([{ pendingOps: [offline] }]);
  } finally {
    vi.useRealTimers();
  }
});
