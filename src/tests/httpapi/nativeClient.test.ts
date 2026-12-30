import { NATIVE_SESSION_TOKEN } from "../fixtures/nativePlatform.ts";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { OpenApi } from "effect/unstable/httpapi";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const answers = new Map([
  ["GET /groups", () => HttpServerResponse.jsonUnsafe({ groups: [] })],
  ["PUT /groups/club/book", () => HttpServerResponse.jsonUnsafe({ hash: "source-1" })],
]);

const worker = HttpRouter.toWebHandler(
  Layer.mergeAll(
    HttpRouter.add(
      "*",
      "/*",
      Effect.gen(function* () {
        const { method, headers, url } = yield* HttpServerRequest.HttpServerRequest;
        const path = new URL(url, "http://localhost").pathname;
        const answer = answers.get(`${method} ${path}`);
        if (headers.authorization !== `Bearer ${NATIVE_SESSION_TOKEN}` || !answer) {
          return HttpServerResponse.text("no answer", { status: 404 });
        }
        return answer();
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

describe("the native app's calls through the Worker's CORS policy", () => {
  beforeEach(() => vi.stubGlobal("fetch", webviewFetch));
  afterEach(() => vi.unstubAllGlobals());

  it("reads structured data with its bearer token", async () => {
    const response = await Effect.runPromise(
      Effect.flatMap(bookclubClient, (client) => client.groups.list()),
    );
    expect(response).toEqual({ groups: [] });
  });

  it("uploads a book with its metadata headers", async () => {
    const payload = new FormData();
    payload.append(UPLOAD_FILE_FIELD, new File(["book"], "book.epub"));
    const response = await Effect.runPromise(
      Effect.flatMap(bookclubClient, (client) =>
        client.groups.uploadBook({
          params: { groupRef: "club" },
          headers: { "x-source-title": "Emma" },
          payload,
        }),
      ),
    );
    expect(response).toEqual({ hash: "source-1" });
  });

  it("allows every method and header the contract declares", async () => {
    expect(endpoints.flatMap(({ headers }) => headers)).toContain("x-source-title");
    // Installed apps still send the trace headers a later client dropped.
    const traced = ["b3", "traceparent"];
    for (const { path, method, headers } of endpoints) {
      await expect(
        preflight(`https://worker.test${path}`, method, [...headers, ...traced]),
        `${method} ${path}`,
      ).resolves.toBeUndefined();
    }
  });
});
