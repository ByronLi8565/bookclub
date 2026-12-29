import { Effect } from "effect";
import { HttpServerRequest } from "effect/unstable/http";
import { HttpApiBuilder } from "effect/unstable/httpapi";
import { monotonicFactory } from "ulidx";
import { BookclubHttp } from "../../shared/http/BookclubHttp.ts";
import { NotFound } from "../../shared/http/errors.ts";
import { CurrentIdentity, type Identity } from "../../shared/http/middleware.ts";
import { sendInvite } from "../services/email.ts";
import type { GroupAgent } from "../state/GroupAgent.ts";
import * as GroupData from "./groupDataHandlers.ts";
import { ensurePublicUrl, onGroup, reservePublicId, resolveGroupAgent } from "./groupLookup.ts";
import { groupAgent, groupCall, io, myAccount, withEnv } from "./io.ts";

const ulid = monotonicFactory();

const groupInviteUrl = (
  request: HttpServerRequest.HttpServerRequest,
  invite: { clubRef: string; token: string; sourceId: string | null },
): string => {
  const query = new URLSearchParams({ invite: invite.token });
  if (invite.sourceId !== null) query.set("book", invite.sourceId);
  return new URL(`/clubs/${invite.clubRef}?${query}`, request.originalUrl).href;
};

type SummaryAnswer = ReturnType<GroupAgent["renameGroup"]>;

/** Runs a member's change against the club behind `groupRef` and answers with the new summary. */
const changeGroup = (
  groupRef: string,
  change: (
    group: DurableObjectStub<GroupAgent>,
    me: Identity,
  ) => SummaryAnswer | Promise<SummaryAnswer>,
) => Effect.map(onGroup(groupRef, change), ({ summary }) => ({ group: summary }));

export const GroupHandlers = HttpApiBuilder.group(BookclubHttp, "groups", (handlers) =>
  handlers
    .handle("list", () =>
      Effect.gen(function* () {
        const ids = yield* myAccount((account) => account.getGroupIds());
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
        const request = yield* HttpServerRequest.HttpServerRequest;
        const invite = yield* onGroup(params.groupRef, (group, me) =>
          group.openInvite(me.id, query.rotate === "1", query.sourceId),
        );
        return { token: invite.token, link: groupInviteUrl(request, invite) };
      }),
    )
    .handle("rename", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, me) => group.renameGroup(me.id, payload.title)),
    )
    .handle("renameBook", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, me) =>
        group.renameBook(me.id, payload.sourceId, payload.title),
      ),
    )
    .handle("resolveBookTitle", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, me) =>
        group.resolveBookTitle(me.id, payload.sourceId, payload.title),
      ),
    )
    .handle("invite", ({ params, payload }) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const invite = yield* onGroup(params.groupRef, (group, me) =>
          group.invite(me.id, payload.email, payload.sourceId),
        );
        yield* withEnv((env) =>
          sendInvite(env, payload.email, invite.displayName, groupInviteUrl(request, invite)),
        );
      }),
    )
    .handle("setMemberRole", ({ params, payload }) =>
      Effect.map(
        onGroup(params.groupRef, (group, me) =>
          group.setMemberRole(me.id, params.memberId, payload.role),
        ),
        ({ roster }) => ({ members: roster }),
      ),
    )
    .handle("join", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, me) => group.redeem(payload.token, me)),
    )
    .handle("deleteBook", ({ params }) =>
      changeGroup(params.groupRef, (group, me) => group.deleteSource(me.id, params.sourceId)),
    )
    .handle("updateBookMetadata", ({ params, payload }) =>
      changeGroup(params.groupRef, (group, me) =>
        group.updateBookMetadata(me.id, params.sourceId, payload),
      ),
    )
    .handle("delete", ({ params }) =>
      Effect.asVoid(onGroup(params.groupRef, (group, me) => group.deleteGroup(me.id))),
    )
    .handle("uploadBook", GroupData.uploadBook)
    .handleRaw("book", GroupData.book)
    .handle("uploadImage", GroupData.uploadImage)
    .handle("images", GroupData.images)
    .handle("deleteImage", GroupData.deleteImage)
    .handleRaw("image", GroupData.image)
    .handleRaw("exportBackup", GroupData.exportBackup)
    .handle("restoreBackup", GroupData.restoreBackup),
);
