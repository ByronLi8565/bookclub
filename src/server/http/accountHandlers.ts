import { Effect } from "effect";
import { HttpApiBuilder } from "effect/unstable/httpapi";
import { BookclubHttp } from "../../shared/http/BookclubHttp.ts";
import { BadRequest, Forbidden, NotFound, Unauthenticated } from "../../shared/http/errors.ts";
import type { BookRecord } from "../../shared/types/bookRecords.ts";
import type { SourceReadingPosition } from "../../shared/types/readingPositions.ts";
import { withAvatar } from "../../shared/types/profiles.ts";
import { CurrentIdentity } from "../../shared/http/middleware.ts";
import { avatarScope, getImage } from "../services/images.ts";
import { groupAgent, groupCall, io, myAccount, withEnv } from "./io.ts";
import { imageResponse, storedImageUpload } from "./uploads.ts";

/** The kind of a book the caller can read. */
const sourceKind = Effect.fn("sourceKind")(function* (groupId: string, sourceId: string) {
  const me = yield* CurrentIdentity;
  const group = yield* groupAgent(groupId);
  const { kind } = yield* groupCall(() => group.memberSourceKind(me.id, sourceId)).pipe(
    // Only creating a club can conflict with one.
    Effect.catchTag("Conflict", Effect.die),
  );
  return kind;
});

/** A stored place cannot describe another format than its book's. */
const requirePlaceIn = Effect.fn("requirePlaceIn")(function* (
  { groupId, sourceId }: BookRecord,
  place: SourceReadingPosition,
) {
  const kind = yield* sourceKind(groupId, sourceId);
  if (kind !== place.kind) return yield* new BadRequest({ error: "kind_mismatch" });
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
        yield* requirePlaceIn(position, position);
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
        yield* requirePlaceIn(bookmark, bookmark.position);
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
