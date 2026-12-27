// @vitest-environment jsdom

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Runtime } from "foldkit";
import { m } from "foldkit/message";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireNoteAgent,
  makeNoteAgentResources,
  makeNoteAgentSubscriptions,
  type NoteAgentConnect,
  type NoteAgentConnectOptions,
  type NoteAgentMessage,
  type NoteAgentRequirements,
  type NoteAgentService,
  type NoteAgentSocket,
  type SocketState,
} from "../../client/foldkit/resources/noteAgent.ts";
import { addNoteOp } from "../../client/logic/notes/noteOps.ts";
import type { NotePersistence } from "../../client/logic/notes/noteStore.ts";
import type { StoredNotes } from "../../client/logic/notes/notesCache.ts";
import { applyOperations, emptyNoteState } from "../../shared/notes/noteState.ts";
import type { NoteChanges, NoteCursor } from "../../shared/notes/noteSync.ts";
import { NoteRejectionReason, type ApplyOpsResult, type NoteOp } from "../../shared/types/notes.ts";
import { everything } from "../fixtures/notes.ts";

const author = { id: "reader-1", name: "Reader One" };

const requirementsFor = (groupId: string): NoteAgentRequirements => ({
  groupId,
  author,
  isOwner: false,
  sessionMode: "web",
});

const memoryPersistence = (): NotePersistence & { readonly saved: StoredNotes[] } => {
  const saved: StoredNotes[] = [];
  return {
    saved,
    load: () => Effect.succeed(null),
    save: (_groupId, value) => Effect.sync(() => void saved.push(value)),
  };
};

const appliedResult = (ops: NoteOp[]): ApplyOpsResult => ({
  appliedOpIds: ops.map((op) => op.opId),
  rejectedOps: [],
});

interface FakeConnection {
  readonly options: NoteAgentConnectOptions;
  readonly applied: NoteOp[][];
  readonly closeCount: () => number;
  readonly completeHandshake: () => void;
  readonly drop: () => void;
}

interface FakeTransport {
  readonly connect: NoteAgentConnect;
  readonly connections: FakeConnection[];
}

const makeTransport = (
  config: {
    readonly hangHandshake?: boolean;
    readonly apply?: (ops: NoteOp[]) => Promise<ApplyOpsResult>;
    readonly sync?: (cursor: NoteCursor | null) => Promise<NoteChanges>;
  } = {},
): FakeTransport => {
  const connections: FakeConnection[] = [];
  const connect: NoteAgentConnect = (options) => {
    let state: SocketState = "connecting";
    let closes = 0;
    const applied: NoteOp[][] = [];
    const socket: NoteAgentSocket = {
      state: () => state,
      applyOperations: (ops) => {
        applied.push(ops);
        return config.apply ? config.apply(ops) : Promise.resolve(appliedResult(ops));
      },
      // A server that has not answered yet, unless the test says what it holds.
      syncNotes: (cursor) => config.sync?.(cursor) ?? new Promise(() => {}),
      close: () => {
        closes += 1;
        state = "closed";
      },
    };
    const completeHandshake = (): void => {
      state = "open";
      options.onSocketState();
    };
    connections.push({
      options,
      applied,
      closeCount: () => closes,
      completeHandshake,
      drop: () => {
        state = "closed";
        options.onSocketState();
      },
    });
    // A real handshake settles after the constructor returns.
    if (config.hangHandshake !== true) queueMicrotask(completeHandshake);
    return socket;
  };
  return { connect, connections };
};

describe("NoteAgent managed resource", () => {
  it("acquires on the notes already stored, without waiting for a handshake", async () => {
    // The offline case: the socket never completes its handshake, and the panel
    // still opens on the notes this device is holding. Waiting here is what left
    // a reader with no connection staring at a loading pane.
    const transport = makeTransport({ hangHandshake: true });
    const persistence = memoryPersistence();

    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* acquireNoteAgent(requirementsFor("club-alpha"), {
            connect: transport.connect,
            persistence,
          });
          return {
            groupId: connection.groupId,
            socket: connection.socket.state(),
            ready: connection.store.getView().ready,
          };
        }),
      ),
    );

    expect(observed).toEqual({ groupId: "club-alpha", socket: "connecting", ready: true });
    expect(transport.connections).toHaveLength(1);
    expect(transport.connections[0]?.options.sessionMode).toBe("web");
  });

  it("closes a socket whose handshake never completes, when the scope goes", async () => {
    const transport = makeTransport({ hangHandshake: true });
    // `Effect.never` holds the scope open past acquisition, which now finishes
    // without the handshake; the socket must still be closed on the way out.
    const fiber = Effect.runFork(
      Effect.scoped(
        acquireNoteAgent(requirementsFor("club-alpha"), {
          connect: transport.connect,
          persistence: memoryPersistence(),
        }).pipe(Effect.andThen(Effect.never)),
      ),
    );

    await vi.waitFor(() => expect(transport.connections).toHaveLength(1));
    expect(transport.connections[0]?.closeCount()).toBe(0);

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(transport.connections[0]?.closeCount()).toBe(1);
  });

  it("flushes pending operations and settles them against the op log", async () => {
    const transport = makeTransport();
    const persistence = memoryPersistence();
    const op = addNoteOp("source-1", "a note", []);

    const notesAfterSnapshot = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* acquireNoteAgent(requirementsFor("club-alpha"), {
            connect: transport.connect,
            persistence,
          });
          yield* connection.enqueue(op);
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(connection.store.hasPending()).toBe(false)),
          );
          // The applied op only becomes a note when the agent broadcasts the
          // committed change back, exactly as the server does.
          const { state } = applyOperations(emptyNoteState(), [op], { author, isOwner: false });
          transport.connections[0]?.options.onChanges(everything(state));
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(connection.store.getView().notes).toHaveLength(1)),
          );
          // The server's copy is saved a moment later, coalesced with any that follow.
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(persistence.saved).toHaveLength(3), { timeout: 3000 }),
          );
          return connection.store.getView().notes.map((note) => note.body);
        }),
      ),
    );

    expect(transport.connections[0]?.applied).toEqual([[op]]);
    expect(notesAfterSnapshot).toEqual(["a note"]);
    // The op log persists the pending op, the settled empty queue, and the
    // committed server copy, so a restart never replays an applied op.
    expect(persistence.saved.map((record) => record.pendingOps.length)).toEqual([1, 0, 0]);
    expect(persistence.saved.at(-1)?.snapshot.notes).toHaveLength(1);
  });

  it("publishes a rejection Message instead of dropping a conflicting operation", async () => {
    const transport = makeTransport({
      apply: (ops) =>
        Promise.resolve({
          appliedOpIds: [],
          rejectedOps: ops.map((op) => ({ opId: op.opId, reason: NoteRejectionReason.Gone })),
        }),
    });
    const op = addNoteOp("source-1", "a doomed note", []);

    const messages = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* acquireNoteAgent(requirementsFor("club-alpha"), {
            connect: transport.connect,
            persistence: memoryPersistence(),
          });
          yield* connection.enqueue(op);
          const events = yield* Effect.promise(() =>
            vi.waitFor(async () => {
              const drained = await Effect.runPromise(Queue.takeAll(connection.events));
              expect(drained.some((event) => event._tag === "RejectedNoteOperations")).toBe(true);
              return drained;
            }),
          );
          return events;
        }),
      ),
    );

    expect(messages).toContainEqual({ _tag: "RejectedNoteOperations", count: 1 });
  });

  it("gives up after the bounded retry and keeps the operation pending", async () => {
    let attempts = 0;
    const transport = makeTransport({
      apply: () => {
        attempts += 1;
        return Promise.reject(new Error("socket died"));
      },
    });

    const pending = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* acquireNoteAgent(requirementsFor("club-alpha"), {
            connect: transport.connect,
            persistence: memoryPersistence(),
            // The production schedule's bound is four retries; the delays are
            // what makes it unusable in a unit test, not the bound.
            retrySchedule: Schedule.upTo({ times: 4 })(Schedule.exponential("1 millis")),
          });
          yield* connection.enqueue(addNoteOp("source-1", "a note", []));
          yield* Effect.promise(() => vi.waitFor(() => expect(attempts).toBe(5)));
          // Long past any further backoff, so a sixth attempt would have shown.
          yield* Effect.sleep("100 millis");
          return connection.store.pending().length;
        }),
      ),
    );

    expect(attempts).toBe(5);
    expect(pending).toBe(1);
  });

  it("sends operations restored from disk after the socket already opened on an empty queue", async () => {
    const transport = makeTransport({ hangHandshake: true });
    const offline = addNoteOp("source-1", "written on the train", []);
    const stored = await Effect.runPromise(Deferred.make<StoredNotes | null>());
    const persistence: NotePersistence = {
      load: () => Deferred.await(stored),
      save: () => Effect.void,
    };

    const fiber = Effect.runFork(
      Effect.scoped(
        acquireNoteAgent(requirementsFor("club-alpha"), {
          connect: transport.connect,
          persistence,
        }).pipe(Effect.andThen(Effect.never)),
      ),
    );
    await vi.waitFor(() => expect(transport.connections).toHaveLength(1));
    // The socket wins the race against IndexedDB and flushes what it has: nothing.
    transport.connections[0]!.completeHandshake();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(transport.connections[0]!.applied).toEqual([]);

    await Effect.runPromise(
      Deferred.succeed(stored, {
        userId: author.id,
        snapshot: emptyNoteState(),
        pendingOps: [offline],
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await vi.waitFor(() =>
      expect(transport.connections[0]!.applied, "the restored note is sent").toEqual([[offline]]),
    );
    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it("re-flushes parked operations when a dropped socket reconnects", async () => {
    const transport = makeTransport();
    const op = addNoteOp("source-1", "a note", []);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* acquireNoteAgent(requirementsFor("club-alpha"), {
            connect: transport.connect,
            persistence: memoryPersistence(),
          });
          const fake = transport.connections[0];
          // Acquisition no longer waits for the socket, so the drop has to.
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(connection.socket.state()).toBe("open")),
          );
          yield* Queue.takeAll(connection.events);
          fake?.drop();
          yield* connection.enqueue(op);
          yield* Effect.sleep("10 millis");
          expect(fake?.applied).toEqual([]);
          expect(connection.store.hasPending()).toBe(true);
          expect(yield* Queue.takeAll(connection.events)).toContainEqual(
            expect.objectContaining({ _tag: "ChangedNotes", pendingNoteIds: [op.noteId] }),
          );

          fake?.completeHandshake();
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(connection.store.hasPending()).toBe(false)),
          );
          expect(fake?.applied).toEqual([[op]]);
          expect(yield* Queue.takeAll(connection.events)).toContainEqual(
            expect.objectContaining({ _tag: "ChangedNotes", pendingNoteIds: [] }),
          );
        }),
      ),
    );
  });

  it("saves what is due when it is released, and never over the next connection's notes", async () => {
    const disk: StoredNotes[] = [];
    const persistence: NotePersistence = {
      load: () => Effect.sync(() => disk.at(-1) ?? null),
      save: (_groupId, value) => Effect.sync(() => void disk.push(value)),
    };
    const transport = makeTransport({ hangHandshake: true });
    const acquire = acquireNoteAgent(requirementsFor("club-alpha"), {
      connect: transport.connect,
      persistence,
    });
    const { state } = applyOperations(emptyNoteState(), [addNoteOp("source-1", "theirs", [])], {
      author,
      isOwner: false,
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await Effect.runPromise(
        Effect.scoped(
          acquire.pipe(
            Effect.tap(() =>
              Effect.sync(() => transport.connections[0]?.options.onChanges(everything(state))),
            ),
          ),
        ),
      );
      expect(disk.at(-1)?.snapshot.notes, "the change due to be saved is on disk").toHaveLength(1);

      const offline = addNoteOp("source-1", "written offline", []);
      await Effect.runPromise(
        Effect.scoped(acquire.pipe(Effect.flatMap(({ enqueue }) => enqueue(offline)))),
      );
      vi.advanceTimersByTime(5_000);
      expect(disk.at(-1)?.pendingOps).toEqual([offline]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("catches up from the copy on disk, asking only for what changed since it", async () => {
    const stored = applyOperations(emptyNoteState(), [addNoteOp("source-1", "kept", [])], {
      author,
      isOwner: false,
    }).state;
    const asked: (NoteCursor | null)[] = [];
    const later = addNoteOp("source-1", "written while away", []);
    const { state: server } = applyOperations(stored, [later], { author, isOwner: false });
    const transport = makeTransport({
      sync: (cursor) => {
        asked.push(cursor);
        return Promise.resolve({
          ...everything(server, 8),
          baseRev: cursor?.rev ?? null,
          notes: server.notes.filter((note) => note.id === later.noteId),
          appliedOpIds: [later.opId],
        });
      },
    });
    const persistence: NotePersistence = {
      load: () =>
        Effect.succeed({
          userId: author.id,
          snapshot: stored,
          cursor: { epoch: "history-1", rev: 7 },
          pendingOps: [],
          updatedAt: "2026-12-01T10:00:00.000Z",
        }),
      save: () => Effect.void,
    };

    const bodies = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* acquireNoteAgent(requirementsFor("club-alpha"), {
            connect: transport.connect,
            persistence,
          });
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(connection.store.getView().notes).toHaveLength(2)),
          );
          return connection.store.getView().notes.map((note) => note.body);
        }),
      ),
    );

    expect(asked).toEqual([{ epoch: "history-1", rev: 7 }]);
    expect(bodies).toEqual(["kept", "written while away"]);
  });

  it("asks again when a broadcast shows it missed a change", async () => {
    let held = emptyNoteState();
    const asked: (NoteCursor | null)[] = [];
    const transport = makeTransport({
      sync: (cursor) => {
        asked.push(cursor);
        return Promise.resolve(everything(held, 3));
      },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* acquireNoteAgent(requirementsFor("club-alpha"), {
            connect: transport.connect,
            persistence: memoryPersistence(),
          });
          yield* Effect.promise(() => vi.waitFor(() => expect(asked).toHaveLength(1)));
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(connection.store.cursor()?.rev).toBe(3)),
          );

          held = applyOperations(held, [addNoteOp("source-1", "missed", [])], {
            author,
            isOwner: false,
          }).state;
          // Revision 5 builds on 4, which never arrived.
          transport.connections[0]?.options.onChanges({
            ...everything(held, 5),
            baseRev: 4,
            notes: [],
          });
          yield* Effect.promise(() => vi.waitFor(() => expect(asked).toHaveLength(2)));
          expect(asked[1]).toEqual({ epoch: "history-1", rev: 3 });
        }),
      ),
    );
  });
});

const Model = Schema.Struct({
  groupId: Schema.NullOr(Schema.String),
  /** The connection the Model believes is live, cleared only by `ReleasedNoteAgent`
   *  — the same lag the app's notes slice has, and the window the release has to
   *  survive. */
  connectionKey: Schema.NullOr(Schema.String),
  peers: Schema.Array(Schema.String),
  log: Schema.Array(Schema.String),
});
type Model = typeof Model.Type;

const SwitchedGroup = m("SwitchedGroup", { groupId: Schema.NullOr(Schema.String) });
type Message = typeof SwitchedGroup.Type | NoteAgentMessage;

const update = (model: Model, message: Message): readonly [Model, []] => {
  const log = [...model.log, message._tag];
  switch (message._tag) {
    case "SwitchedGroup":
      return [{ ...model, groupId: message.groupId, peers: [], log }, []];
    case "ConnectedNoteAgent":
      return [{ ...model, connectionKey: message.groupId, log }, []];
    case "ReleasedNoteAgent":
    case "FailedNoteAgentConnection":
      return [{ ...model, connectionKey: null, peers: [], log }, []];
    case "ChangedNoteAgentPresence":
      return [{ ...model, peers: message.peers.map((peer) => peer.name), log }, []];
    default:
      return [{ ...model, log }, []];
  }
};

describe("NoteAgent managed resource inside a Foldkit runtime", () => {
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    );
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  const startRuntime = (transport: FakeTransport) => {
    const container = document.createElement("div");
    container.id = "note-agent-resource-test";
    document.body.appendChild(container);

    const managedResources = makeNoteAgentResources<Model>({
      modelToRequirements: (model) =>
        model.groupId === null ? Option.none() : Option.some(requirementsFor(model.groupId)),
      connect: transport.connect,
      persistence: memoryPersistence(),
    });
    const subscriptions = makeNoteAgentSubscriptions<Model>((model) => model.connectionKey);

    return Runtime.embed(
      Runtime.makeElement<Model, Message, never, NoteAgentService>({
        Model,
        container,
        init: () =>
          [{ groupId: "club-alpha", connectionKey: null, peers: [], log: [] }, []] as const,
        update,
        view: (model, h) =>
          h.main(
            [],
            [
              h.p([], [`log:${model.log.join(",")}`]),
              h.p([], [`peers:${model.peers.join(",")}`]),
              h.button([h.OnClick(SwitchedGroup({ groupId: "club-beta" }))], ["switch"]),
              h.button([h.OnClick(SwitchedGroup({ groupId: null }))], ["leave"]),
            ],
          ),
        managedResources,
        subscriptions,
        devTools: false,
      }),
    );
  };

  const log = (): string => document.querySelector("p")?.textContent ?? "";
  const peers = (): string => document.querySelectorAll("p")[1]?.textContent ?? "";
  const button = (label: string): HTMLButtonElement | undefined =>
    [...document.querySelectorAll("button")].find((element) => element.textContent === label);

  it("maps presence callbacks to Messages and releases the prior connection on a key change", async () => {
    const transport = makeTransport();
    const handle = startRuntime(transport);

    await vi.waitFor(() => expect(transport.connections).toHaveLength(1));
    await vi.waitFor(() => expect(log()).toContain("ConnectedNoteAgent"));

    transport.connections[0]?.options.onPresence([
      { id: "reader-2", name: "Reader Two", role: "member" },
    ]);
    await vi.waitFor(() => expect(peers()).toBe("peers:Reader Two"));

    button("switch")?.click();
    await vi.waitFor(() => expect(transport.connections).toHaveLength(2));
    expect(transport.connections[1]?.options.groupId).toBe("club-beta");
    // Foldkit releases the previous resource on a forked interrupt, so the old
    // close can land after the new acquire. The replacement must survive it.
    await vi.waitFor(() => expect(transport.connections[0]?.closeCount()).toBe(1));
    await vi.waitFor(() => expect(log()).toContain("ReleasedNoteAgent"));
    expect(transport.connections[1]?.closeCount()).toBe(0);

    transport.connections[1]?.options.onPresence([
      { id: "reader-3", name: "Reader Three", role: "member" },
    ]);
    await vi.waitFor(() => expect(peers()).toBe("peers:Reader Three"));

    handle.dispose();
    await vi.waitFor(() => expect(transport.connections[1]?.closeCount()).toBe(1));
  });

  it("puts stored notes in the Model when the handshake never lands", async () => {
    // The whole offline chain: no socket ever opens, the resource still resolves,
    // and the notes view reaches the Model — which is what lets the panel render
    // instead of sitting on its loading state.
    const transport = makeTransport({ hangHandshake: true });
    const handle = startRuntime(transport);

    await vi.waitFor(() => expect(log()).toContain("ConnectedNoteAgent"));
    await vi.waitFor(() => expect(log()).toContain("ChangedNotes"));
    expect(transport.connections[0]?.closeCount()).toBe(0);

    handle.dispose();
  });

  it("survives the release when the Model still believes the connection is live", async () => {
    // Leaving a club drops the resource's requirements at once while the Model
    // holds the connection key until `ReleasedNoteAgent` lands. The finalizer
    // shuts the event queue down inside that window, and an interruption
    // reaching the subscription there took the whole application down with it.
    const transport = makeTransport();
    const handle = startRuntime(transport);

    await vi.waitFor(() => expect(log()).toContain("ConnectedNoteAgent"));
    button("leave")?.click();

    await vi.waitFor(() => expect(log()).toContain("ReleasedNoteAgent"));
    await vi.waitFor(() => expect(transport.connections[0]?.closeCount()).toBe(1));
    expect(transport.connections).toHaveLength(1);
    expect(document.body.textContent).not.toContain("Application Crash");
    // Still the application's own view, still taking messages.
    expect(button("switch")).toBeDefined();

    handle.dispose();
  });
});
