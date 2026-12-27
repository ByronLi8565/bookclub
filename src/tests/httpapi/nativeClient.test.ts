import { NATIVE_SESSION_TOKEN } from "../fixtures/nativePlatform.ts";
import { Effect, Layer, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { OpenApi } from "effect/unstable/httpapi";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../client/logic/net/api.ts";
import { bookclubClient } from "../../client/logic/net/bookclubClient.ts";
import { NativeCorsLayer } from "../../server/http/nativeCors.ts";
import { BookclubHttp } from "../../shared/http/BookclubHttp.ts";
import { UPLOAD_FILE_FIELD } from "../../shared/http/uploads.ts";

const WEBVIEW_ORIGIN = "capacitor://localhost";
const SAFELISTED_METHODS = new Set(["GET", "HEAD", "POST"]);
const SAFELISTED_REQUEST_HEADERS = new Set(["accept", "accept-language", "content-language"]);
const SAFELISTED_CONTENT_TYPES = [
  "application/x-www-form-urlencoded",
  "multipart/form-data",
  "text/plain",
];
const SAFELISTED_RESPONSE_HEADERS = new Set([
  "cache-control",
  "content-language",
  "content-length",
  "content-type",
  "expires",
  "last-modified",
  "pragma",
]);

const received: { method: string; path: string; authorization: string | undefined }[] = [];

const answers = new Map([
  ["GET /groups", () => HttpServerResponse.jsonUnsafe({ groups: [] })],
  ["GET /groups/club/book", () => HttpServerResponse.text("book")],
  ["PUT /groups/club/book", () => HttpServerResponse.jsonUnsafe({ hash: "source-1" })],
  ["DELETE /groups/club", () => HttpServerResponse.empty({ status: 204 })],
  ["POST /groups/club/invite", () => HttpServerResponse.empty({ status: 204 })],
]);

const worker = HttpRouter.toWebHandler(
  Layer.mergeAll(
    HttpRouter.add(
      "*",
      "/*",
      Effect.gen(function* () {
        const { method, headers, url } = yield* HttpServerRequest.HttpServerRequest;
        const path = new URL(url, "http://localhost").pathname;
        received.push({ method, path, authorization: headers.authorization });
        return (
          answers.get(`${method} ${path}`)?.() ??
          HttpServerResponse.text("no answer", { status: 404 })
        );
      }),
    ),
    NativeCorsLayer,
  ),
  { disableLogger: true },
);
afterAll(worker.dispose);

const listed = (response: Response, header: string): Set<string> =>
  new Set((response.headers.get(header) ?? "").toLowerCase().split(/\s*,\s*/u));

const needsPreflight = (name: string, value: string): boolean =>
  name === "content-type"
    ? !SAFELISTED_CONTENT_TYPES.some((type) => value.startsWith(type))
    : !SAFELISTED_REQUEST_HEADERS.has(name);

const preflight = async (url: string, method: string, headers: readonly string[]) => {
  const response = await worker.handler(
    new Request(url, {
      method: "OPTIONS",
      headers: {
        origin: WEBVIEW_ORIGIN,
        "access-control-request-method": method,
        "access-control-request-headers": headers.join(","),
      },
    }),
  );
  if (response.headers.get("access-control-allow-origin") !== WEBVIEW_ORIGIN) {
    throw new TypeError("CORS: preflight refused the origin");
  }
  if (
    !SAFELISTED_METHODS.has(method) &&
    !listed(response, "access-control-allow-methods").has(method.toLowerCase())
  ) {
    throw new TypeError(`CORS: ${method} is not allowed`);
  }
  const allowed = listed(response, "access-control-allow-headers");
  const refused = headers.filter((name) => !allowed.has(name));
  if (refused.length > 0) throw new TypeError(`CORS: ${refused.join(", ")} not allowed`);
};

/** Fetch as a cross-origin webview performs it, with the real CORS layer as the far side. */
const webviewFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const unsafe = [...request.headers].filter(([name, value]) => needsPreflight(name, value));
  if (unsafe.length > 0 || !SAFELISTED_METHODS.has(request.method)) {
    await preflight(
      request.url,
      request.method,
      unsafe.map(([name]) => name),
    );
  }
  request.headers.set("origin", WEBVIEW_ORIGIN);
  const response = await worker.handler(request);
  if (response.headers.get("access-control-allow-origin") !== WEBVIEW_ORIGIN) {
    throw new TypeError("CORS: the response is not readable");
  }
  const exposed = listed(response, "access-control-expose-headers");
  const readable = [...response.headers].filter(
    ([name]) => SAFELISTED_RESPONSE_HEADERS.has(name) || exposed.has(name),
  );
  return new Response(response.body, { status: response.status, headers: readable });
};

const endpoints = Object.entries(OpenApi.fromApi(BookclubHttp).paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    path,
    method: method.toUpperCase(),
    headers: operation.parameters.flatMap((parameter) =>
      parameter.in === "header" ? [parameter.name.toLowerCase()] : [],
    ),
  })),
);

const params = { groupRef: "club" };

const bookUpload = (): FormData => {
  const payload = new FormData();
  payload.append(UPLOAD_FILE_FIELD, new File(["book"], "book.epub"));
  return payload;
};

describe("the native app's calls through the Worker's CORS policy", () => {
  beforeEach(() => {
    received.length = 0;
    vi.stubGlobal("fetch", webviewFetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reads structured data", async () => {
    const response = await Effect.runPromise(
      Effect.flatMap(bookclubClient, (client) => client.groups.list()),
    );

    expect(response).toEqual({ groups: [] });
    expect(received).toEqual([
      { method: "GET", path: "/groups", authorization: `Bearer ${NATIVE_SESSION_TOKEN}` },
    ]);
  });

  it("sends a JSON body", async () => {
    await Effect.runPromise(
      Effect.flatMap(bookclubClient, (client) =>
        client.groups.invite({ params, payload: { email: "reader@example.com" } }),
      ),
    );

    expect(received).toMatchObject([{ method: "POST", path: "/groups/club/invite" }]);
  });

  it("deletes", async () => {
    await Effect.runPromise(
      Effect.flatMap(bookclubClient, (client) => client.groups.delete({ params })),
    );

    expect(received).toMatchObject([{ method: "DELETE", path: "/groups/club" }]);
  });

  it("uploads a book with its metadata headers", async () => {
    const response = await Effect.runPromise(
      Effect.flatMap(bookclubClient, (client) =>
        client.groups.uploadBook({
          params,
          headers: {
            "x-source-title": "Emma",
            "x-source-author": "Jane%20Austen",
            "x-source-word-count": "160000",
          },
          payload: bookUpload(),
        }),
      ),
    );

    expect(response).toEqual({ hash: "source-1" });
  });

  it("downloads a book", async () => {
    const chunks = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* bookclubClient;
        const stream = yield* client.groups.book({ params, query: { sourceId: "source-1" } });
        return yield* Stream.runCollect(stream);
      }),
    );

    expect(chunks.map((chunk) => new TextDecoder().decode(chunk)).join("")).toBe("book");
  });

  it("fetches bytes outside the generated client", async () => {
    const response = await apiFetch("/groups/club/book");

    expect(await response.text()).toBe("book");
  });

  it("allows every method and header the contract declares", async () => {
    expect(endpoints.flatMap(({ headers }) => headers)).toContain("x-source-title");
    for (const { path, method, headers } of endpoints) {
      await expect(
        preflight(`https://worker.test${path}`, method, headers),
        `${method} ${path}`,
      ).resolves.toBeUndefined();
    }
  });
});
