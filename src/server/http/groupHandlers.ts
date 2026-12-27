import { Effect } from "effect";
import { HttpServerRequest } from "effect/unstable/http";
import { HttpApiBuilder } from "effect/unstable/httpapi";
import { monotonicFactory } from "ulidx";
import { BookclubHttp } from "../../shared/http/BookclubHttp.ts";
import { NotFound } from "../../shared/http/errors.ts";
import { CurrentIdentity } from "../../shared/http/middleware.ts";
import { sendInvite } from "../services/email.ts";
import type { GroupAgent } from "../state/GroupAgent.ts";
import { CloudflareEnv } from "./cloudflare.ts";
import * as GroupData from "./groupDataHandlers.ts";
import { ensurePublicUrl, reservePublicId, resolveGroupAgent } from "./groupLookup.ts";
import { authAgent, groupAgent, groupCall, io } from "./io.ts";

const ulid = monotonicFactory();

const groupInviteUrl = (
  request: HttpServerRequest.HttpServerRequest,
  invite: { clubRef: string; token: string; sourceId: string | null },
): string => {
  const query = new URLSearchParams({ invite: invite.token });
  if (invite.sourceId !== null) query.set("book", invite.sourceId);
  return new URL(`/clubs/${invite.clubRef}?${query}`, request.originalUrl).href;
};

/** Runs a member's change against the club behind `groupRef` and answers with the new summary. */
const changeGroup = Effect.fn("changeGroup")(function* (
  groupRef: string,
  change: (
    group: DurableObjectStub<GroupAgent>,
    callerId: string,
  ) => ReturnType<GroupAgent["renameGroup"]> | Promise<ReturnType<GroupAgent["renameGroup"]>>,
) {
  const me = yield* CurrentIdentity;
  const group = yield* resolveGroupAgent(groupRef);
  const { summary } = yield* groupCall(async () => await change(group, me.id));
  return { group: summary };
});

export const GroupHandlers = HttpApiBuilder.group(BookclubHttp, "groups", (handlers) =>
  handlers
    .handle("list", () =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const auth = yield* authAgent(me.email);
        const ids = yield* io(() => auth.getGroupIds());
        const entries = yield* Effect.forEach(
          ids,
          (id) =>
            Effect.gen(function* () {
              const group = yield* groupAgent(id);
              const summary = yield* io(() => group.getSummary());
              return { group, summary };
            }),
          { concurrency: 4 },
        );
        // Legacy URL assignment can write to the same registry for several clubs.
        const groups = yield* Effect.forEach(entries, ({ group, summary }) =>
          summary ? ensurePublicUrl(group, summary) : Effect.succeed(null),
        );
        return { groups: groups.filter((group) => group !== null) };
      }),
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const groupId = ulid();
        const publicId = yield* reservePublicId(groupId);
        const group = yield* groupAgent(groupId);
        const { summary } = yield* groupCall(() => group.create(payload.displayName, publicId, me));
        return { group: summary };
      }),
    )
    .handle("get", ({ params }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const group = yield* resolveGroupAgent(params.groupRef);
        const view = yield* io(() => group.view(me));
        return view ?? (yield* new NotFound({ error: "not_found" }));
      }),
    )
    .handle("inviteLink", ({ params, query }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const group = yield* resolveGroupAgent(params.groupRef);
        const invite = yield* groupCall(() =>
          group.openInvite(me.id, query.rotate === "1", query.sourceId),
        );
        return { token: invite.token, link: groupInviteUrl(request, invite) };
      }),
    )
    .handle("rename", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, callerId) => group.renameGroup(callerId, payload.title)),
    )
    .handle("renameBook", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, callerId) =>
        group.renameBook(callerId, payload.sourceId, payload.title),
      ),
    )
    .handle("resolveBookTitle", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, callerId) =>
        group.resolveBookTitle(callerId, payload.sourceId, payload.title),
      ),
    )
    .handle("invite", ({ params, payload }) =>
      Effect.gen(function* () {
        const env = yield* CloudflareEnv;
        const me = yield* CurrentIdentity;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const group = yield* resolveGroupAgent(params.groupRef);
        const invite = yield* groupCall(() => group.invite(me.id, payload.email, payload.sourceId));
        yield* io(() =>
          sendInvite(env, payload.email, invite.displayName, groupInviteUrl(request, invite)),
        );
      }),
    )
    .handle("setMemberRole", ({ params, payload }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const group = yield* resolveGroupAgent(params.groupRef);
        const { roster } = yield* groupCall(() =>
          group.setMemberRole(me.id, params.memberId, payload.role),
        );
        return { members: roster };
      }),
    )
    .handle("join", ({ params, payload }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const group = yield* resolveGroupAgent(params.groupRef);
        const { summary } = yield* groupCall(() => group.redeem(payload.token, me));
        return { group: summary };
      }),
    )
    .handle("deleteBook", ({ params }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const group = yield* resolveGroupAgent(params.groupRef);
        const result = yield* groupCall(() => group.deleteSource(me.id, params.sourceId));
        return { group: result.summary };
      }),
    )
    .handle("updateBookMetadata", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, callerId) =>
        group.updateBookMetadata(callerId, params.sourceId, payload),
      ),
    )
    .handle("delete", ({ params }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const group = yield* resolveGroupAgent(params.groupRef);
        yield* groupCall(() => group.deleteGroup(me.id));
      }),
    )
    .handle("uploadBook", ({ params, headers, payload }) =>
      GroupData.uploadBook(params.groupRef, headers, payload),
    )
    .handleRaw("book", ({ params, query }) => GroupData.book(params.groupRef, query.sourceId))
    .handle("uploadImage", ({ params, payload }) => GroupData.uploadImage(params.groupRef, payload))
    .handle("images", ({ params }) => GroupData.images(params.groupRef))
    .handle("deleteImage", ({ params }) => GroupData.deleteImage(params.groupRef, params.imageId))
    .handleRaw("image", ({ params }) => GroupData.image(params.groupRef, params.imageId))
    .handleRaw("exportBackup", ({ params }) => GroupData.exportBackup(params.groupRef))
    .handle("restoreBackup", ({ params, payload }) =>
      GroupData.restoreBackup(params.groupRef, payload),
    ),
);
