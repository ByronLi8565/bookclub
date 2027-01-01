import { Effect } from "effect";
import { HttpApiBuilder } from "effect/unstable/httpapi";
import { BookclubHttp } from "../../shared/http/BookclubHttp.ts";
import { BadRequest, Forbidden, NotFound, Unauthenticated } from "../../shared/http/errors.ts";
import { GroupFailureReason } from "../../shared/types/groups.ts";
import { withAvatar } from "../../shared/types/profiles.ts";
import { CurrentIdentity } from "../../shared/http/middleware.ts";
import { avatarScope, getImage } from "../services/images.ts";
import { groupAgent, io, myAccount, withEnv } from "./io.ts";
import { imageResponse, storedImageUpload } from "./uploads.ts";

/** The kind of a book the caller can read, so a stored position cannot describe another format. */
const sourceKind = Effect.fn("sourceKind")(function* (groupId: string, sourceId: string) {
  const me = yield* CurrentIdentity;
  const group = yield* groupAgent(groupId);
  const result = yield* io(() => group.memberSourceKind(me.id, sourceId));
  if (result.ok) return result.kind;
  if (result.reason === GroupFailureReason.NotMember) {
    return yield* new Forbidden({ error: "not_member" });
  }
  return yield* new NotFound({ error: "bad_source" });
});

export const AccountHandlers = HttpApiBuilder.group(BookclubHttp, "accounts", (handlers) =>
  handlers
    .handle("prefs", () =>
      Effect.map(
        myAccount((account) => account.getPrefs()),
        (prefs) => ({ prefs }),
      ),
    )
    .handle("setPrefs", ({ payload }) =>
      Effect.map(
        myAccount((account) => account.setPrefs(payload.prefs)),
        (prefs) => ({ prefs }),
      ),
    )
    .handle("readingPosition", ({ query: { groupId, sourceId } }) =>
      Effect.gen(function* () {
        yield* sourceKind(groupId, sourceId);
        const position = yield* myAccount((account) =>
          account.getReadingPosition(groupId, sourceId),
        );
        return { position };
      }),
    )
    .handle("setReadingPosition", ({ payload: { position } }) =>
      Effect.gen(function* () {
        const kind = yield* sourceKind(position.groupId, position.sourceId);
        if (kind !== position.kind) return yield* new BadRequest({ error: "kind_mismatch" });
        return { position: yield* myAccount((account) => account.setReadingPosition(position)) };
      }),
    )
    .handle("readingPositions", () =>
      Effect.map(
        myAccount((account) => account.getReadingPositions()),
        (positions) => ({ positions }),
      ),
    )
    .handle("bookmarks", ({ query: { groupId, sourceId } }) =>
      Effect.gen(function* () {
        yield* sourceKind(groupId, sourceId);
        return {
          bookmarks: yield* myAccount((account) => account.getBookmarks(groupId, sourceId)),
        };
      }),
    )
    .handle("setBookmark", ({ payload: { bookmark } }) =>
      Effect.gen(function* () {
        const kind = yield* sourceKind(bookmark.groupId, bookmark.sourceId);
        if (kind !== bookmark.position.kind) {
          return yield* new BadRequest({ error: "kind_mismatch" });
        }
        return { bookmarks: yield* myAccount((account) => account.setBookmark(bookmark)) };
      }),
    )
    .handle("readMarks", () =>
      Effect.map(
        myAccount((account) => account.getReadMarks()),
        (marks) => ({ marks }),
      ),
    )
    .handle("setReadMark", ({ payload: { mark } }) =>
      Effect.gen(function* () {
        yield* sourceKind(mark.groupId, mark.sourceId);
        return { mark: yield* myAccount((account) => account.setReadMark(mark)) };
      }),
    )
    .handle("uploadAvatar", ({ payload }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const image = yield* storedImageUpload(avatarScope(me.id), payload);
        const user = yield* myAccount((account) => account.setAvatarImageId(image.id));
        if (!user) return yield* new Unauthenticated({ error: "unauthenticated" });
        return image;
      }),
    )
    .handle("setClubProfile", ({ params, payload: { displayName } }) =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const group = yield* groupAgent(params.groupRef);
        const member = yield* io(() => group.memberProfile(me.id));
        if (!member) return yield* new Forbidden({ error: "not_member" });
        const user = yield* myAccount((account) =>
          account.setClubDisplayName(params.groupRef, displayName),
        );
        if (!user) return yield* new Unauthenticated({ error: "unauthenticated" });
        return { profile: withAvatar({ id: me.id, displayName }, user.avatarImageId) };
      }),
    )
    .handleRaw("avatar", ({ params }) =>
      Effect.gen(function* () {
        const object = yield* withEnv((env) =>
          getImage(env, avatarScope(params.userId), params.imageId),
        );
        if (!object) return yield* new NotFound({ error: "not_found" });
        return imageResponse(object);
      }),
    ),
);
