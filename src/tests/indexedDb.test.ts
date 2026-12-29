import * as Effect from "effect/Effect";
import { afterEach, expect, it, vi } from "vitest";

class Database extends EventTarget {
  readonly close = vi.fn();
  outcome: "complete" | "abort" = "complete";

  /** Settles the request, then the transaction, as the browser does. */
  transaction() {
    const outcome = this.outcome;
    const answer = () => {
      const request = Object.assign(new EventTarget(), { result: "book", error: null });
      queueMicrotask(() => {
        request.dispatchEvent(new Event("success"));
        queueMicrotask(() => transaction.dispatchEvent(new Event(outcome)));
      });
      return request;
    };
    const transaction = Object.assign(new EventTarget(), {
      error: outcome === "abort" ? new DOMException("full", "QuotaExceededError") : null,
      objectStore: () => ({ get: answer, put: answer }),
    });
    return transaction;
  }
}

function openRequest() {
  return Object.assign(new EventTarget(), { result: new Database() });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("falls back while an upgrade is blocked and closes the late connection before retrying", async () => {
  const blocked = openRequest();
  const next = openRequest();
  const open = vi.fn().mockReturnValueOnce(blocked).mockReturnValueOnce(next);
  vi.stubGlobal("indexedDB", { open });
  const { BOOKS_STORE, idbGet } = await import("../client/logic/db.ts");
  const load = () =>
    Effect.runPromise(idbGet(BOOKS_STORE, "source").pipe(Effect.orElseSucceed(() => null)));

  const first = load();
  blocked.dispatchEvent(new Event("blocked"));
  await expect(first).resolves.toBeNull();
  await expect(load()).resolves.toBeNull();
  expect(open).toHaveBeenCalledTimes(1);

  blocked.dispatchEvent(new Event("success"));
  expect(blocked.result.close).toHaveBeenCalledOnce();
  const retry = load();
  next.dispatchEvent(new Event("success"));
  await expect(retry).resolves.toBe("book");
  expect(open).toHaveBeenCalledTimes(2);
});

it("closes and forgets the cached database when another tab upgrades it", async () => {
  const current = openRequest();
  const next = openRequest();
  const open = vi.fn().mockReturnValueOnce(current).mockReturnValueOnce(next);
  vi.stubGlobal("indexedDB", { open });
  const { BOOKS_STORE, idbGet } = await import("../client/logic/db.ts");
  const load = () => Effect.runPromise(idbGet(BOOKS_STORE, "source"));

  const first = load();
  current.dispatchEvent(new Event("success"));
  await expect(first).resolves.toBe("book");

  current.result.dispatchEvent(new Event("versionchange"));
  expect(current.result.close).toHaveBeenCalledOnce();
  const retry = load();
  next.dispatchEvent(new Event("success"));
  await expect(retry).resolves.toBe("book");
  expect(open).toHaveBeenCalledTimes(2);
});

it("reports a write the browser accepted and then could not commit", async () => {
  const opened = openRequest();
  opened.result.outcome = "abort";
  vi.stubGlobal("indexedDB", { open: () => opened });
  const { BOOKS_STORE, idbPut } = await import("../client/logic/db.ts");

  const saving = Effect.runPromise(Effect.flip(idbPut(BOOKS_STORE, "source", "book")));
  opened.dispatchEvent(new Event("success"));
  expect((await saving).cause).toMatchObject({ name: "QuotaExceededError" });
});
