import { Effect } from "effect";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";
import { HttpApiClient } from "effect/unstable/httpapi";
import { Http } from "foldkit";
import { BookclubHttp } from "../../../shared/http/BookclubHttp.ts";
import { apiOrigin, isNative, loadSessionToken, reportSessionExpiry } from "./api.ts";

const withNativeSession = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.mapRequestEffect(client, (request) =>
    Effect.promise(loadSessionToken).pipe(
      Effect.map((token) =>
        token === null
          ? request
          : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${token}`),
      ),
    ),
  );

export const bookclubClient = HttpApiClient.make(BookclubHttp, {
  baseUrl: apiOrigin || undefined,
  transformClient: (client) =>
    HttpClient.tap(isNative ? withNativeSession(client) : client, (response) =>
      Effect.sync(() => reportSessionExpiry(response.status, response.request.url)),
    ),
}).pipe(Effect.provide(Http.layer));

type BookclubClient = Effect.Success<typeof bookclubClient>;

/** One contract call whose every ending is a Message, which is all a Command may answer with. */
export const requestApi = <A, E, R, Succeeded, Failed>(
  call: (client: BookclubClient) => Effect.Effect<A, E, R>,
  onSuccess: (answer: A) => Succeeded,
  onFailure: (error: unknown) => Failed,
): Effect.Effect<Succeeded | Failed, never, R> =>
  bookclubClient.pipe(
    Effect.flatMap(call),
    Effect.map(onSuccess),
    Effect.catch((error) => Effect.succeed(onFailure(error))),
  );
