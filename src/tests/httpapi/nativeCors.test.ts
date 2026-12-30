import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { afterAll, describe, expect, it } from "vitest";
import { nativeCors, NativeCorsLayer } from "../../server/http/nativeCors.ts";

const Routes = Layer.mergeAll(
  HttpRouter.add("GET", "/plain", HttpServerResponse.text("plain")),
  HttpRouter.add(
    "GET",
    "/varied",
    HttpServerResponse.text("varied", { headers: { vary: "Accept-Encoding" } }),
  ),
  NativeCorsLayer,
);

const app = HttpRouter.toWebHandler(Routes, { disableLogger: true });

afterAll(app.dispose);

const request = (path: string, init?: RequestInit) =>
  app.handler(new Request(`http://localhost${path}`, init));

const runWithOrigin = (
  origin: string,
  method: string,
  response: HttpServerResponse.HttpServerResponse,
) =>
  Effect.runPromise(
    nativeCors(Effect.succeed(response)).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("http://localhost/agents/note-agent/x", { method, headers: { origin } }),
        ),
      ),
    ),
  );

// workerd's upgrade Response is unavailable under vitest, so a real Response carries a stand-in
// webSocket property; only its presence on an inner raw Response drives the pass-through branch.
const webSocketResponse = () => {
  const inner = new Response(null, { status: 200 });
  Object.defineProperty(inner, "webSocket", { value: { accept: () => {} } });
  return HttpServerResponse.raw(inner);
};

describe("native CORS middleware", () => {
  it("lets a disallowed preflight fall through to the router", async () => {
    const response = await request("/plain", {
      method: "OPTIONS",
      headers: { origin: "https://example.com" },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("appends Origin to an existing Vary instead of overwriting it", async () => {
    const response = await request("/varied", { headers: { origin: "https://localhost" } });

    expect(response.headers.get("vary")).toBe("Accept-Encoding, Origin");
    expect(response.headers.get("access-control-allow-origin")).toBe("https://localhost");
  });

  it.each([
    ["a raw response wrapping an inner WebSocket Response", webSocketResponse(), 200],
    ["a genuine 101 response", HttpServerResponse.empty({ status: 101 }), 101],
  ])("passes %s through untouched", async (_, upgrade, status) => {
    const result = await runWithOrigin("capacitor://localhost", "GET", upgrade);

    expect(result).toBe(upgrade);
    expect(result.headers["access-control-allow-origin"]).toBeUndefined();
    expect(result.headers.vary).toBeUndefined();
    expect(result.status).toBe(status);
  });
});
