import { Effect, Stream } from "effect";
import { contentTypeFor, extensionFor, sniffSourceKind } from "../../../shared/types/sources.ts";
import { bookclubClient } from "../net/bookclubClient.ts";

/** The download carries no source kind, so the file's first bytes say which it is. */
export const downloadBook = (groupRef: string, sourceId: string) =>
  Effect.gen(function* () {
    const client = yield* bookclubClient;
    const stream = yield* client.groups.book({ params: { groupRef }, query: { sourceId } });
    // SAFETY: the response stream yields Uint8Array chunks backed by ArrayBuffer, not SharedArrayBuffer.
    const blob = new Blob([...(yield* Stream.runCollect(stream))] as BlobPart[]);
    const head = yield* Effect.tryPromise({
      try: () => blob.slice(0, 4).arrayBuffer(),
      catch: (cause) => cause,
    });
    const kind = sniffSourceKind(head) ?? "epub";
    return new File([blob], `${sourceId}.${extensionFor(kind)}`, { type: contentTypeFor(kind) });
  });
