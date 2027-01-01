import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/unstable/httpapi";
import { PasskeyInfo } from "../types/passkeys.ts";
import { PublicUser, Session } from "./compatibility.ts";
import {
  AuthenticationOptions,
  AuthenticationResponse,
  RegistrationOptions,
  RegistrationResponse,
} from "./webauthn.ts";
import { Authentication } from "./middleware.ts";
import { Email, LoginCode, NewPassword, Required, emailField } from "./fields.ts";
import {
  BadRequest,
  Forbidden,
  InternalError,
  NotFound,
  RateLimited,
  Unauthenticated,
} from "./errors.ts";

// Sign-in forms have always answered a malformed email with the generic code.
const LoginEmail = emailField(new BadRequest({ error: "invalid_request" }));

const DevSession = Schema.Struct({
  devSignedIn: Schema.Literal(true),
  user: PublicUser,
  token: Schema.String,
}).pipe(HttpApiSchema.status(200));
// `set-cookie` is a forbidden response header: the browser stores the cookie but
// hides it from `fetch`, so a client decoding these responses never sees it.
const CookieHeaders = { "set-cookie": Schema.optionalKey(Schema.String) };
const DevSessionWithCookie = HttpApiSchema.WithHeaders(DevSession, CookieHeaders);
const SessionWithCookie = HttpApiSchema.WithHeaders(Session, CookieHeaders);
const SignedOut = HttpApiSchema.WithHeaders(HttpApiSchema.NoContent, CookieHeaders);

export const AuthHttp = HttpApiGroup.make("auth").add(
  HttpApiEndpoint.post("start", "/auth/start", {
    payload: Schema.Struct({ email: Email }),
    success: [DevSessionWithCookie, HttpApiSchema.NoContent],
    error: [BadRequest, RateLimited, InternalError],
  }),
  HttpApiEndpoint.post("verify", "/auth/verify", {
    payload: Schema.Struct({ email: LoginEmail, code: LoginCode }),
    success: SessionWithCookie,
    error: [BadRequest, InternalError],
  }),
  HttpApiEndpoint.post("signout", "/auth/signout", { success: SignedOut }),
  HttpApiEndpoint.get("me", "/auth/me", {
    success: Schema.Struct({ user: PublicUser }),
    error: Unauthenticated,
  }).middleware(Authentication),
  HttpApiEndpoint.post("passwordLogin", "/auth/password", {
    payload: Schema.Struct({ email: LoginEmail, password: Required }),
    success: SessionWithCookie,
    error: [BadRequest, RateLimited, InternalError],
  }),
  HttpApiEndpoint.put("setPassword", "/me/password", {
    payload: Schema.Struct({
      password: NewPassword,
      currentPassword: Schema.optionalKey(Schema.String),
    }),
    error: [BadRequest, Unauthenticated, Forbidden, RateLimited],
  }).middleware(Authentication),
  HttpApiEndpoint.delete("removePassword", "/me/password", {
    payload: Schema.Struct({ currentPassword: Schema.String }),
    error: [BadRequest, Unauthenticated, Forbidden, RateLimited],
  }).middleware(Authentication),
  HttpApiEndpoint.post("passkeyRegistrationOptions", "/auth/passkey/register/options", {
    success: RegistrationOptions,
    error: Unauthenticated,
  }).middleware(Authentication),
  HttpApiEndpoint.post("verifyPasskeyRegistration", "/auth/passkey/register/verify", {
    payload: Schema.Struct({
      response: RegistrationResponse,
      label: Schema.optionalKey(Schema.String),
    }),
    success: Schema.Struct({ ok: Schema.Literal(true) }),
    error: [BadRequest, Unauthenticated],
  }).middleware(Authentication),
  HttpApiEndpoint.post("passkeyLoginOptions", "/auth/passkey/login/options", {
    payload: Schema.Struct({ email: Email }),
    success: AuthenticationOptions,
    error: [BadRequest, NotFound, InternalError],
  }),
  HttpApiEndpoint.post("verifyPasskeyLogin", "/auth/passkey/login/verify", {
    payload: Schema.Struct({ response: AuthenticationResponse }),
    success: Session,
    error: [BadRequest, InternalError],
  }),
  HttpApiEndpoint.get("passkeys", "/me/passkeys", {
    success: Schema.Struct({ passkeys: Schema.Array(PasskeyInfo), hasPassword: Schema.Boolean }),
    error: Unauthenticated,
  }).middleware(Authentication),
  HttpApiEndpoint.delete("removePasskey", "/me/passkeys/:id", {
    params: { id: Schema.String },
    error: [Unauthenticated, NotFound],
  }).middleware(Authentication),
);
