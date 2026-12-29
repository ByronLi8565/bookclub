import { expect, it, vi } from "vitest";
import type { PasswordHash } from "../server/auth/password.ts";
import { AuthAgent } from "../server/state/AuthAgent.ts";
import { DEFAULT_USER_PREFS } from "../shared/types/userPrefs.ts";

// Workerd-only Agent storage is replaced with an in-memory state boundary here.
// oxlint-disable-next-line anti-slop/no-module-mocking
vi.mock("agents", async () => await import("./fixtures/agents.ts"));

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

async function accountAwaitingCode() {
  const sent: string[] = [];
  const env = Object.assign(Object.create(null), {
    EMAIL_FROM: "club@example.com",
    EMAIL: { send: ({ text }: { text: string }) => Promise.resolve(void sent.push(text)) },
  });
  const account = new AuthAgent(Object.create(null), env);
  await account.startLogin("reader@example.com");
  const code = /\d{6}/u.exec(sent[0])?.[0];
  if (code === undefined) throw new Error("no login code was sent");
  const guess = (value: string) => account.verifyLogin("reader@example.com", value);
  return { code, wrong: code === "000000" ? "000001" : "000000", guess };
}

it("counts login codes guessed at the same time against one limit", async () => {
  const { code, wrong, guess } = await accountAwaitingCode();
  const guesses = await Promise.all(Array.from({ length: 6 }, () => guess(wrong)));

  expect(guesses.filter((result) => !result.ok && result.reason === "bad_code")).toHaveLength(5);
  expect((await guess(code)).ok).toBe(false);
});

it("does not revive a used login code when a wrong guess finishes late", async () => {
  const { code, wrong, guess } = await accountAwaitingCode();
  const [accepted] = await Promise.all([guess(code), guess(wrong)]);

  expect(accepted.ok).toBe(true);
  expect(await guess(code)).toEqual({ ok: false, reason: "no_pending" });
});
