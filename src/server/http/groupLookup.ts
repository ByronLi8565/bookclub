import { Effect } from "effect";
import { randomId } from "../../shared/crypto.ts";
import { publicIdFromGroupUrl } from "../../shared/groupUrls.ts";
import { NotFound, ServiceUnavailable } from "../../shared/http/errors.ts";
import { CurrentIdentity, type Identity } from "../../shared/http/middleware.ts";
import type { GroupSummary } from "../../shared/types/groups.ts";
import type { GroupAgent } from "../state/GroupAgent.ts";
import { groupAgent, groupCall, groupRegistry, io } from "./io.ts";

const PUBLIC_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export const reservePublicId = Effect.fn("reservePublicId")(function* (groupId: string) {
  const registry = yield* groupRegistry;
  for (let tries = 0; tries < 10; tries++) {
    const publicId = randomId(6, PUBLIC_ID_ALPHABET);
    if (yield* io(() => registry.reservePublicId(publicId, groupId))) return publicId;
  }
  return yield* new ServiceUnavailable({ error: "id_exhausted" });
});

/** A club URL's `slug-publicId` ref, resolved to the Group behind it. */
export const resolveGroupAgent = Effect.fn("resolveGroupAgent")(function* (groupRef: string) {
  const publicId = publicIdFromGroupUrl(groupRef);
  if (!publicId) return yield* new NotFound({ error: "not_found" });
  const registry = yield* groupRegistry;
  const groupId = yield* io(() => registry.resolvePublicId(publicId));
  if (!groupId) return yield* new NotFound({ error: "not_found" });
  return yield* groupAgent(groupId);
});

/** The caller's own request to the club behind `groupRef`, which decides whether to allow it. */
export const onGroup = <A>(
  groupRef: string,
  call: (group: DurableObjectStub<GroupAgent>, me: Identity) => A,
) =>
  Effect.gen(function* () {
    const me = yield* CurrentIdentity;
    const group = yield* resolveGroupAgent(groupRef);
    return yield* groupCall(() => call(group, me));
  });

/** Clubs created before public URLs existed receive one the first time they are listed. */
export const ensurePublicUrl = Effect.fn("ensurePublicUrl")(function* (
  group: DurableObjectStub<GroupAgent>,
  summary: GroupSummary,
) {
  if (summary.publicId !== "") return summary;
  const publicId = yield* reservePublicId(summary.groupId);
  return (yield* io(() => group.assignPublicUrl(publicId))) ?? summary;
});
