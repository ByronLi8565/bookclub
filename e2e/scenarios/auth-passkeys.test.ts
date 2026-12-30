import { expect } from "vitest";
import { scenario } from "../src/scenario.ts";
import { identityFrom } from "../src/surfaces/api.ts";

scenario("Auth · a registered passkey signs you in on its own", {}, async (ctx) => {
  const api = ctx.need("api");
  const auth = ctx.need("auth");

  const member = await api.newIdentity();

  const authenticator = await auth.registerPasskey(member, "MacBook Touch ID");

  const passkeys = await auth.listPasskeys(member);
  expect(
    passkeys.map((p) => p.label),
    "the registered passkey is listed for the account",
  ).toContain("MacBook Touch ID");
  expect(passkeys, "exactly one passkey is registered").toHaveLength(1);

  const submit = await auth.signPasskeyLogin(member.user.email, authenticator);
  const reauthed = await identityFrom(await submit(), "passkey login");
  expect(reauthed.user.id, "passkey login resolves to the same user").toBe(member.user.id);

  const me = await api.request(reauthed, "/auth/me");
  expect(me.status, "the passkey session is accepted by /auth/me").toBe(200);
  expect(await me.json(), "and reports the right identity").toMatchObject({
    user: { id: member.user.id, email: member.user.email },
  });

  const replayed = await submit();
  expect(replayed.status, "a captured passkey login cannot be used again").toBe(400);
  expect(await replayed.json()).toMatchObject({ error: "challenge_expired" });

  const forged = await auth.signPasskeyLogin(member.user.email, authenticator.impostor());
  expect(await (await forged()).json(), "another key cannot sign for the passkey").toMatchObject({
    error: "verification_failed",
  });

  const stranger = await api.newIdentity();
  const options = await api.request(stranger, "/auth/passkey/login/options", {
    method: "POST",
    body: JSON.stringify({ email: stranger.user.email }),
  });
  expect(options.status, "an account without passkeys has no login options").toBe(404);
});
