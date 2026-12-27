import { expect, it, vi } from "vitest";
import type { PasswordHash } from "../server/auth/password.ts";
import { AuthAgent } from "../server/state/AuthAgent.ts";
import { DEFAULT_USER_PREFS } from "../shared/types/userPrefs.ts";

// Workerd-only Agent storage is replaced with an in-memory state boundary here.
// oxlint-disable-next-line anti-slop/no-module-mocking
vi.mock("agents", () => ({
  Agent: class<State> {
    initialState!: State;
    private stored?: State;

    get state(): State {
      return this.stored ?? this.initialState;
    }

    setState(state: State): void {
      this.stored = state;
    }
  },
}));

const { hashing, hashed } = vi.hoisted(() => {
  function deferred<A>() {
    let resolve: (value: A) => void = () => {
      throw new Error("Promise resolver has not been initialized");
    };
    const promise = new Promise<A>((complete) => {
      resolve = complete;
    });
    return { promise, resolve };
  }

  return { hashing: deferred<void>(), hashed: deferred<PasswordHash>() };
});
// The password hash is held until the other account write completes.
// oxlint-disable-next-line anti-slop/no-module-mocking
vi.mock("../server/auth/password.ts", () => ({
  hashPassword: () => {
    hashing.resolve();
    return hashed.promise;
  },
}));

it("keeps a reader's settings change while their password is being saved", async () => {
  const account = new AuthAgent(Object.create(null), Object.create(null));
  account.devLogin("reader@example.com");
  const passwordSaved = account.setPassword("test password");
  await hashing.promise;

  account.setPrefs({
    ...DEFAULT_USER_PREFS,
    reader: { ...DEFAULT_USER_PREFS.reader, smartArrows: "off" },
  });
  hashed.resolve({ hash: "test-hash", salt: "test-salt", iterations: 100_000 });

  expect(await passwordSaved).toEqual({ ok: true });
  expect(account.getAccountSecurity().hasPassword).toBe(true);
  expect(account.getPrefs().reader.smartArrows).toBe("off");
});
