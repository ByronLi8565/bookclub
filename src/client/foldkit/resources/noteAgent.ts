import { AgentClient } from "agents/client";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ManagedResource, Subscription } from "foldkit";
import { m } from "foldkit/message";
import type { NoteAgent, OnlinePeer } from "../../../server/state/NoteAgent.ts";
import type { NoteState } from "../../../shared/notes/noteState.ts";
import { NOTES_CHANGED, NoteChanges } from "../../../shared/notes/noteSync.ts";
import { GroupRole, GroupRoleSchema } from "../../../shared/types/groups.ts";
import { NoteAuthor, type Note, type NoteOp } from "../../../shared/types/notes.ts";
import { apiOrigin, isNative, loadSessionToken } from "../../logic/net/api.ts";
import { NoteStore } from "../../logic/notes/noteStore.ts";

/** Whose notes, in which club. A change to any of it is a different socket. */
export const NoteAgentRequirements = Schema.Struct({
  groupId: Schema.String,
  author: NoteAuthor,
  isOwner: Schema.Boolean,
});
export type NoteAgentRequirements = typeof NoteAgentRequirements.Type;

const OnlinePeerSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  role: GroupRoleSchema,
  avatarImageId: Schema.optionalKey(Schema.String),
});

export const ConnectedNoteAgent = m("ConnectedNoteAgent", { groupId: Schema.String });
export const ReleasedNoteAgent = m("ReleasedNoteAgent");
export const ChangedNoteAgentPresence = m("ChangedNoteAgentPresence", {
  peers: Schema.Array(OnlinePeerSchema),
});
// The store hands over notes decoded once at the socket. Checking each again
// here would copy the club's whole history on every change, and the copy
// would cost every row its identity, which the notes panel memoizes on.
const DecodedNotes = Schema.declare(
  (input: unknown): input is readonly Note[] => Array.isArray(input),
  { identifier: "DecodedNotes" },
);

export const ChangedNotes = m("ChangedNotes", {
  notes: DecodedNotes,
  pendingNoteIds: Schema.Array(Schema.String),
  failedNoteIds: Schema.Array(Schema.String),
});
export const RejectedNoteOperations = m("RejectedNoteOperations");
export const CompletedNoteOperation = m("CompletedNoteOperation");

type NoteAgentMessage =
  | typeof ConnectedNoteAgent.Type
  | typeof ReleasedNoteAgent.Type
  | typeof ChangedNoteAgentPresence.Type
  | typeof ChangedNotes.Type
  | typeof RejectedNoteOperations.Type
  | typeof CompletedNoteOperation.Type;

// Decoded once here, at the socket: everything past it trusts the shape.
const decodeNoteChanges = Schema.decodeUnknownSync(NoteChanges);

interface NoteAgentConnection {
  readonly groupId: string;
  readonly events: Queue.Dequeue<NoteAgentMessage>;
  readonly enqueue: (op: NoteOp) => Effect.Effect<void>;
}

const NoteAgentResource = ManagedResource.tag<NoteAgentConnection>()("NoteAgent");
export type NoteAgentService = ManagedResource.ServiceOf<typeof NoteAgentResource>;

const openSocket = (groupId: string) =>
  new AgentClient<NoteAgent, Partial<NoteState>>({
    agent: "note-agent",
    name: groupId,
    host: isNative ? new URL(apiOrigin).host : window.location.host,
    // null tokens are dropped by partysocket's query serializer, so an
    // unauthenticated socket simply omits the param (and the gate 401s).
    query: isNative ? async () => ({ token: await loadSessionToken() }) : undefined,
  });

const closeSocket = (socket: ReturnType<typeof openSocket>): void => {
  // Aborting a handshake makes WebKit log a console error, and a quick club
  // switch releases sockets mid-handshake all the time. Letting it settle
  // first costs one round trip on a socket nobody reads any more.
  if (socket.readyState !== socket.CONNECTING) return socket.close();
  const settle = (): void => socket.close();
  socket.addEventListener("open", settle, { once: true });
  socket.addEventListener("error", settle, { once: true });
};

// The client reconnects a dropped socket by itself; this is for a call that
// failed on a live one. Ops past it wait on disk for the next open or write.
const RETRY = Schedule.exponential("300 millis").pipe(
  Schedule.jittered,
  Schedule.upTo({ times: 4 }),
);

// Every event is a "latest wins" projection, so a slow consumer should drop the
// oldest rather than block a socket callback.
const EVENT_BUFFER = 128;

const scopedQueue = <A>(capacity: number) =>
  Effect.acquireRelease(Queue.sliding<A>(capacity), Queue.shutdown);

/** Resolves on the notes this device already holds, not on the handshake: a
 *  reader with no connection still reads and writes those. */
export const acquireNoteAgent = ({
  groupId,
  author,
  isOwner,
}: NoteAgentRequirements): Effect.Effect<NoteAgentConnection, never, Scope.Scope> =>
  Effect.gen(function* () {
    const events = yield* scopedQueue<NoteAgentMessage>(EVENT_BUFFER);
    const publish = (event: NoteAgentMessage): void => {
      Queue.offerUnsafe(events, event);
    };
    // Asks that arrive while an exchange is running collapse into one more.
    const asks = yield* scopedQueue<true>(1);
    const askToExchange = (): void => {
      Queue.offerUnsafe(asks, true);
    };

    const store = yield* Effect.acquireRelease(
      NoteStore.open(
        groupId,
        { author, role: isOwner ? GroupRole.Owner : GroupRole.Member },
        (view) => publish(ChangedNotes(view)),
      ),
      (opened) => opened.release(),
    );
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => openSocket(groupId)),
      (opened) => Effect.sync(() => closeSocket(opened)),
    );
    const isOpen = (): boolean => socket.readyState === socket.OPEN;

    let behind = true;
    const fallBehind = (): void => {
      behind = true;
      askToExchange();
    };
    const ingest = (changes: NoteChanges): void => {
      if (!store.ingest(changes)) fallBehind();
    };
    socket.addEventListener("open", fallBehind);
    socket.addEventListener("message", (event) => {
      // SAFETY: the Agent websocket protocol sends JSON text messages with this envelope.
      const parsed = JSON.parse(event.data as string) as {
        type?: string;
        users?: OnlinePeer[];
        changes?: unknown;
      };
      if (parsed.type === "presence" && parsed.users) {
        publish(ChangedNoteAgentPresence({ peers: parsed.users }));
      }
      if (parsed.type === NOTES_CHANGED) ingest(decodeNoteChanges(parsed.changes));
    });

    const sendPending = Effect.gen(function* () {
      const ops = store.pending;
      if (!isOpen() || ops.length === 0) return;
      const result = yield* Effect.tryPromise(() => socket.stub.applyOperations(ops));
      store.settle(result);
      if (result.rejectedOps.length > 0) publish(RejectedNoteOperations());
    });
    const catchUp = Effect.gen(function* () {
      if (!isOpen() || !behind) return;
      // Cleared first, so a gap found while this is on its way is asked about too.
      behind = false;
      const changes = yield* Effect.tryPromise(async () =>
        decodeNoteChanges(await socket.stub.syncNotes(store.cursor)),
      ).pipe(Effect.tapError(() => Effect.sync(() => (behind = true))));
      ingest(changes);
    });
    const exchange = Effect.forEach([sendPending, catchUp], (step) =>
      step.pipe(Effect.retry(RETRY), Effect.ignore),
    );
    yield* Queue.take(asks).pipe(Effect.andThen(exchange), Effect.forever, Effect.forkScoped);

    return {
      groupId,
      events,
      enqueue: (op) => store.enqueue(op).pipe(Effect.andThen(Effect.sync(askToExchange))),
    };
  });

export const makeNoteAgentResources = <Model>(
  modelToMaybeRequirements: (model: Model) => Option.Option<NoteAgentRequirements>,
) =>
  ManagedResource.make<Model, NoteAgentMessage>()((entry) => ({
    noteAgent: entry(Schema.Option(NoteAgentRequirements), {
      resource: NoteAgentResource,
      modelToMaybeRequirements,
      acquire: acquireNoteAgent,
      release: () => Effect.void,
      onAcquired: ({ groupId }) => ConnectedNoteAgent({ groupId }),
      onAcquireError: () => ReleasedNoteAgent(),
      onReleased: () => ReleasedNoteAgent(),
    }),
  }));

/**
 * Streams the live connection's events into the Message loop. The key is null
 * until `ConnectedNoteAgent` arrives, because a stream started before that has
 * no queue to read, and changes with the club, whose queue is a new one.
 */
export const makeNoteAgentSubscriptions = <Model>(
  modelToConnectionKey: (model: Model) => string | null,
) =>
  Subscription.make<Model, NoteAgentMessage, NoteAgentService>()((entry) => ({
    noteAgentEvents: entry(
      { connectionKey: Schema.NullOr(Schema.String) },
      {
        modelToDependencies: (model) => ({ connectionKey: modelToConnectionKey(model) }),
        dependenciesToStream: ({ connectionKey }) =>
          connectionKey === null
            ? Stream.empty
            : Stream.unwrap(
                Effect.map(NoteAgentResource.get, ({ events }) => Stream.fromQueue(events)),
              ).pipe(
                // Leaving a club shuts the queue down before the Model has
                // dropped the key, which reaches the reader here as an
                // interruption. Left to propagate, it crashes the application.
                Stream.catchCause(() => Stream.empty),
              ),
      },
    ),
  }));

export const enqueueNoteOperation = (
  op: NoteOp,
): Effect.Effect<typeof CompletedNoteOperation.Type, never, NoteAgentService> =>
  NoteAgentResource.get.pipe(
    Effect.flatMap((connection) => connection.enqueue(op)),
    Effect.ignore,
    Effect.as(CompletedNoteOperation()),
  );
