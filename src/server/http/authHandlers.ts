import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { Effect, Option } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { HttpApiBuilder, HttpApiSchema } from "effect/unstable/httpapi";
import { BookclubHttp } from "../../shared/http/BookclubHttp.ts";
import { BadRequest, Forbidden, NotFound, RateLimited } from "../../shared/http/errors.ts";
import { CHALLENGE_COOKIE, challengeCookie, readChallenge } from "../auth/challenge.ts";
import { clearedCookie, publicUser, sessionCredentials } from "../auth/cookies.ts";
import {
  RP_NAME,
  rpConfig,
  type StoredCredential,
  toStoredCredential,
  toWebAuthnCredential,
} from "../auth/webauthn.ts";
import { CurrentIdentity } from "../../shared/http/middleware.ts";
import type { AuthFailureReason, User } from "../state/AuthAgent.ts";
import { CloudflareEnv } from "./cloudflare.ts";
import { accountAgent, authAgent, io, myAccount, withEnv } from "./io.ts";

const encoder = new TextEncoder();
const rawJson = (body: unknown) => HttpServerResponse.jsonUnsafe(body);
const relyingParty = Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
  rpConfig(request.originalUrl),
);

const passwordFailure = (reason: AuthFailureReason) => {
  if (reason === "rate_limited") return new RateLimited({ error: reason });
  if (reason === "bad_current") return new Forbidden({ error: reason });
  return new BadRequest({ error: reason });
};

const sessionFor = (user: User) =>
  Effect.map(
    withEnv((env) => sessionCredentials(env, user)),
    ({ cookie, token }) => ({ cookie, body: { user: publicUser(user), token } }),
  );

const signedIn = (user: User) =>
  Effect.map(sessionFor(user), ({ cookie, body }) =>
    HttpApiSchema.withHeaders({ body, headers: { "set-cookie": cookie } }),
  );

const descriptors = (credentials: StoredCredential[]) =>
  credentials.map(({ id, transports }) => ({ id, transports }));

/** A ceremony the verifier rejects, by throwing or by answer, is the caller's failure. */
const verified = <A extends { verified: boolean }>(verify: () => Promise<A>) =>
  Effect.tryPromise(verify).pipe(
    Effect.option,
    Effect.flatMap((result) =>
      Option.isSome(result) && result.value.verified
        ? Effect.succeed(result.value)
        : Effect.fail(new BadRequest({ error: "verification_failed" })),
    ),
  );

export const AuthHandlers = HttpApiBuilder.group(BookclubHttp, "auth", (handlers) =>
  handlers
    .handle("start", ({ payload }) =>
      Effect.gen(function* () {
        const env = yield* CloudflareEnv;
        const { email } = payload;
        const auth = yield* authAgent(email);
        if (env.DEV_AUTH === "true") {
          const user = yield* io(() => auth.devLogin(email));
          const { cookie, body } = yield* sessionFor(user);
          return HttpApiSchema.withHeaders({
            body: { devSignedIn: true, ...body },
            headers: { "set-cookie": cookie },
          });
        }
        const sent = yield* io(() => auth.startLogin(email));
        if (!sent) return yield* new RateLimited({ error: "rate_limited" });
      }),
    )
    .handle("verify", ({ payload }) =>
      Effect.gen(function* () {
        const { email, code } = payload;
        const auth = yield* authAgent(email);
        const result = yield* io(() => auth.verifyLogin(email, code));
        if (!result.ok) return yield* new BadRequest({ error: result.reason });
        return yield* signedIn(result.user);
      }),
    )
    .handle("signout", () =>
      Effect.succeed(
        HttpApiSchema.withHeaders({ body: undefined, headers: { "set-cookie": clearedCookie() } }),
      ),
    )
    .handle("me", () => Effect.map(CurrentIdentity, (identity) => ({ user: identity })))
    .handle("passwordLogin", ({ payload }) =>
      Effect.gen(function* () {
        const auth = yield* authAgent(payload.email);
        const result = yield* io(() => auth.loginWithPassword(payload.email, payload.password));
        if (!result.ok) {
          return yield* result.reason === "rate_limited"
            ? new RateLimited({ error: result.reason })
            : new BadRequest({ error: result.reason });
        }
        return yield* signedIn(result.user);
      }),
    )
    .handle("setPassword", ({ payload }) =>
      Effect.gen(function* () {
        const result = yield* myAccount((account) =>
          account.setPassword(payload.password, payload.currentPassword),
        );
        if (!result.ok) return yield* passwordFailure(result.reason);
      }),
    )
    .handle("removePassword", ({ payload }) =>
      Effect.gen(function* () {
        const result = yield* myAccount((account) =>
          account.removePassword(payload.currentPassword),
        );
        if (!result.ok) return yield* passwordFailure(result.reason);
      }),
    )
    .handle("passkeyRegistrationOptions", () =>
      Effect.gen(function* () {
        const me = yield* CurrentIdentity;
        const auth = yield* accountAgent;
        const existing = yield* io(() => auth.listCredentials());
        const { rpID } = yield* relyingParty;
        const options = yield* io(() =>
          generateRegistrationOptions({
            rpName: RP_NAME,
            rpID,
            userID: encoder.encode(me.id),
            userName: me.email,
            userDisplayName: me.name,
            attestationType: "none",
            excludeCredentials: descriptors(existing),
            authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
          }),
        );
        yield* io(() => auth.startRegistration(options.challenge));
        return rawJson(options);
      }),
    )
    .handle("verifyPasskeyRegistration", ({ payload }) =>
      Effect.gen(function* () {
        const auth = yield* accountAgent;
        const challenge = yield* io(() => auth.takeRegistrationChallenge());
        if (!challenge) return yield* new BadRequest({ error: "challenge_expired" });
        const { rpID, origin } = yield* relyingParty;
        const verification = yield* verified(() =>
          verifyRegistrationResponse({
            response: payload.response,
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRPID: rpID,
            requireUserVerification: false,
          }),
        );
        const { credential } = verification.registrationInfo!;
        yield* io(() =>
          auth.addCredential(toStoredCredential(credential, payload.label || "Passkey")),
        );
        return rawJson({ ok: true });
      }),
    )
    .handle("passkeyLoginOptions", ({ payload }) =>
      Effect.gen(function* () {
        const env = yield* CloudflareEnv;
        const { email } = payload;
        const auth = yield* authAgent(email);
        const credentials = yield* io(() => auth.listCredentials());
        if (credentials.length === 0) return yield* new NotFound({ error: "no_passkeys" });
        const { rpID } = yield* relyingParty;
        const options = yield* io(() =>
          generateAuthenticationOptions({
            rpID,
            allowCredentials: descriptors(credentials),
            userVerification: "preferred",
          }),
        );
        const cookie = yield* io(() =>
          challengeCookie(email, options.challenge, env.SESSION_HMAC_SECRET),
        );
        return rawJson(options).pipe(HttpServerResponse.setHeader("set-cookie", cookie));
      }),
    )
    .handle("verifyPasskeyLogin", ({ payload }) =>
      Effect.gen(function* () {
        const env = yield* CloudflareEnv;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const pending = yield* io(() =>
          readChallenge(request.headers.cookie, env.SESSION_HMAC_SECRET),
        );
        if (!pending) return yield* new BadRequest({ error: "challenge_expired" });
        const auth = yield* authAgent(pending.email);
        const stored = yield* io(() => auth.getCredentialById(payload.response.id));
        if (!stored) return yield* new BadRequest({ error: "unknown_credential" });
        const { rpID, origin } = yield* relyingParty;
        const verification = yield* verified(() =>
          verifyAuthenticationResponse({
            response: payload.response,
            expectedChallenge: pending.challenge,
            expectedOrigin: origin,
            expectedRPID: rpID,
            credential: toWebAuthnCredential(stored),
            requireUserVerification: false,
          }),
        );
        // A signed challenge stays valid until it expires, so the account spends it here.
        if (!(yield* io(() => auth.consumeLoginChallenge(pending.challenge, pending.exp)))) {
          return yield* new BadRequest({ error: "challenge_expired" });
        }
        yield* io(() => auth.bumpCounter(stored.id, verification.authenticationInfo.newCounter));
        const user = yield* io(() => auth.getUser());
        if (!user) return yield* new BadRequest({ error: "no_user" });
        const { cookie, body } = yield* sessionFor(user);
        return rawJson(body).pipe(
          HttpServerResponse.setCookieUnsafe(CHALLENGE_COOKIE, "", {
            httpOnly: true,
            secure: true,
            sameSite: "lax",
            path: "/",
            maxAge: 0,
          }),
          HttpServerResponse.setHeader("set-cookie", cookie),
        );
      }),
    )
    .handle("passkeys", () => myAccount((account) => account.getAccountSecurity()))
    .handle("removePasskey", ({ params }) =>
      Effect.gen(function* () {
        if (!(yield* myAccount((account) => account.removeCredential(params.id))))
          return yield* new NotFound({ error: "not_found" });
      }),
    ),
);
