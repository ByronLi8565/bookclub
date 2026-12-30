import { Effect, Schema } from "effect";
import { Command, type Update } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { PublicUser } from "../../shared/http/compatibility.ts";
import { passkeyLogin, passkeysSupported } from "../logic/auth/authClient.ts";
import { loginErrorMessage } from "../logic/auth/authMessages.ts";
import { isNative, setSessionToken } from "../logic/net/api.ts";
import { apiErrorCode, apiFailure } from "../logic/net/failure.ts";
import { bookclubClient } from "../logic/net/bookclubClient.ts";
import { buttonView } from "./button.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalView } from "./modal.ts";
import {
  cachedSessionUser,
  forgetSessionUser,
  rememberSessionUser,
  watchForSignOut,
} from "./offlineCache.ts";
import { RaisedToast } from "./toast.ts";

/** An email with an optional password, or a passkey; then the code that was
 *  mailed out if neither shortcut applied. */
const LoginForm = {
  step: Schema.Literals(["email", "code", "done"]),
  email: Schema.String,
  password: Schema.String,
  code: Schema.String,
};

export const LoginModel = Schema.Struct({
  ...LoginForm,
  error: Schema.NullOr(Schema.String),
  busy: Schema.Boolean,
});
export type LoginModel = typeof LoginModel.Type;

export const initialLoginModel = (step: LoginModel["step"] = "email"): LoginModel => ({
  step,
  email: "",
  password: "",
  code: "",
  error: null,
  busy: false,
});

export const LoadedSession = m("LoadedSession", { user: PublicUser });
/** Silent on purpose: an anonymous visitor is an ordinary state, not a failure to report. */
export const NoSession = m("NoSession");
export const SignedOut = m("SignedOut");
export const DismissedLogin = m("DismissedLogin");

// One field at a time: a handler that outlives an edit to another field would
// otherwise write that field's stale value back over it.
export const ChangedLoginField = m("ChangedLoginField", {
  field: Schema.Literals(["email", "password", "code"]),
  value: Schema.String,
});
export const SubmittedLogin = m("SubmittedLogin", { passkey: Schema.Boolean });
export const SentLoginCode = m("SentLoginCode");
export const FailedLogin = m("FailedLogin", { error: Schema.String });

const LoginMessage = Schema.Union([ChangedLoginField, SubmittedLogin, SentLoginCode, FailedLogin]);
export type LoginMessage = typeof LoginMessage.Type;
export const isLoginMessage = tagGuard(LoginMessage);

/**
 * Who is signed in, according to the server. A server that answers is believed,
 * including when it says nobody; only one that never answered falls back to the
 * identity this device cached, which keeps a reader signed in with no connection.
 */
export const LoadSession = Command.define("LoadSession", {
  messages: [LoadedSession, NoSession],
  execute: Effect.suspend(() => {
    const signedOutSince = watchForSignOut();
    return bookclubClient.pipe(
      Effect.flatMap((client) => client.auth.me({})),
      Effect.map(({ user }) => {
        if (signedOutSince()) return NoSession();
        rememberSessionUser(user);
        return LoadedSession({ user });
      }),
      Effect.catch((error) =>
        Effect.sync(() => {
          // A server in trouble has not said who is signed in, any more than silence has.
          if (apiFailure(error) === "signedout") forgetSessionUser();
          const cached = cachedSessionUser();
          return cached === null ? NoSession() : LoadedSession({ user: cached });
        }),
      ),
    );
  }),
});

const forgetSession = Effect.sync(forgetSessionUser).pipe(
  Effect.andThen(Effect.promise(() => setSessionToken(null))),
);

export const ForgetSession = Command.define("ForgetSession", {
  messages: [NoSession],
  execute: forgetSession.pipe(Effect.as(NoSession())),
});

const requestSignOut = bookclubClient.pipe(Effect.flatMap((client) => client.auth.signout({})));

export const SignOut = Command.define("SignOut", {
  messages: [SignedOut, RaisedToast],
  // The native app is signed in for as long as it holds its token, so dropping
  // that signs it out whether or not the server hears of it. On the web only the
  // server can clear the cookie.
  execute: isNative
    ? forgetSession.pipe(Effect.andThen(Effect.ignore(requestSignOut)), Effect.as(SignedOut()))
    : requestSignOut.pipe(
        Effect.andThen(forgetSession),
        Effect.as(SignedOut()),
        Effect.orElseSucceed(() =>
          RaisedToast({
            type: "error",
            title: "Something went wrong",
            message: "Couldn't sign out. Try again.",
          }),
        ),
      ),
});

const SignIn = Schema.Struct({ ...LoginForm, passkey: Schema.Boolean });

/** With neither a code nor a password typed the server mails a code and answers
 *  with no content, except that a dev worker signs the reader in outright. */
const signIn = ({ step, email, password, code }: typeof SignIn.Type) =>
  Effect.gen(function* () {
    const { auth } = yield* bookclubClient;
    if (step === "code") return (yield* auth.verify({ payload: { email, code } })).body;
    if (password !== "") return (yield* auth.passwordLogin({ payload: { email, password } })).body;
    return (yield* auth.start({ payload: { email } }))?.body;
  });

export const SubmitLogin = Command.define("SubmitLogin", {
  args: SignIn.fields,
  messages: [LoadedSession, SentLoginCode, FailedLogin],
  execute: (form) =>
    Effect.gen(function* () {
      const session = yield* form.passkey ? passkeyLogin(form.email) : signIn(form);
      if (session === undefined) return SentLoginCode();
      // The native app carries its session as a bearer token rather than a cookie.
      yield* Effect.promise(() => setSessionToken(session.token ?? null));
      rememberSessionUser(session.user);
      return LoadedSession({ user: session.user });
    }).pipe(Effect.catch((error) => Effect.succeed(FailedLogin({ error: apiErrorCode(error) })))),
});

/** A sign-in that vanishes instantly reads as a failure, so the success note
 *  stays up for a beat before the modal goes away. */
export const CloseLoginAfterSuccess = Command.define("CloseLoginAfterSuccess", {
  messages: [DismissedLogin],
  execute: Effect.sleep("1200 millis").pipe(Effect.as(DismissedLogin())),
});

export const updateLogin = (
  model: LoginModel,
  message: LoginMessage,
): Update.Return<LoginModel, LoginMessage | typeof LoadedSession.Type> => {
  switch (message._tag) {
    case "ChangedLoginField":
      return [{ ...model, [message.field]: message.value }, []];
    case "SubmittedLogin": {
      const { step, email, password, code } = model;
      return [
        { ...model, busy: true, error: null },
        [SubmitLogin({ step, email, password, code, passkey: message.passkey })],
      ];
    }
    case "SentLoginCode":
      return [{ ...model, step: "code", busy: false }, []];
    case "FailedLogin":
      return [{ ...model, busy: false, error: loginErrorMessage(message.error) }, []];
  }
};

type LoginHtml<Message> = HtmlBuilder<Message | LoginMessage | typeof DismissedLogin.Type>;

const emailStep = <Message>(model: LoginModel, h: LoginHtml<Message>): readonly (Html | null)[] => [
  h.input([
    h.Id("login-email"),
    h.Type("email"),
    // `webauthn` is what offers a passkey from the browser's own autofill.
    h.Autocomplete("username webauthn"),
    h.AriaLabel("Email address"),
    h.Placeholder("you@example.com"),
    h.Value(model.email),
    h.OnInput((value) => ChangedLoginField({ field: "email", value })),
  ]),
  h.input([
    h.Id("login-password"),
    h.Type("password"),
    h.Autocomplete("current-password"),
    h.AriaLabel("Password (optional)"),
    h.Placeholder("password (optional)"),
    h.Value(model.password),
    h.OnInput((value) => ChangedLoginField({ field: "password", value })),
  ]),
  h.button(
    [
      h.Type("submit"),
      h.Class("primary"),
      h.Title(model.password === "" ? "Send a sign-in code" : "Sign in with password"),
      h.Disabled(model.busy || model.email === ""),
    ],
    [model.password === "" ? "send code" : "sign in"],
  ),
  passkeysSupported()
    ? buttonView(
        h,
        {
          className: "login-passkey plain-button",
          title: "Sign in with a passkey",
          disabled: model.busy || model.email === "",
          onClick: SubmittedLogin({ passkey: true }),
        },
        ["use a passkey"],
      )
    : null,
];

const codeStep = <Message>(model: LoginModel, h: LoginHtml<Message>): readonly Html[] => [
  h.p([h.Class("modal-note")], [`Enter the code we sent to ${model.email}.`]),
  h.input([
    h.Id("login-code"),
    h.Type("text"),
    h.InputMode("numeric"),
    h.AriaLabel("Verification code"),
    h.Placeholder("6-digit code"),
    h.Value(model.code),
    h.OnInput((value) => ChangedLoginField({ field: "code", value })),
  ]),
  h.button(
    [
      h.Type("submit"),
      h.Class("primary"),
      h.Title("Verify code"),
      h.Disabled(model.busy || model.code === ""),
    ],
    ["verify"],
  ),
];

export const loginView = <Message>(model: LoginModel, h: LoginHtml<Message>): Html =>
  modalView<Message | LoginMessage | typeof DismissedLogin.Type>(
    { title: "sign in", onClose: DismissedLogin() },
    h,
    [
      h.div(
        [h.Class("modal-body")],
        [
          model.step === "done"
            ? h.p([h.Class("modal-success")], ["\u2713 Sign in successful"])
            : h.form(
                [h.OnSubmit(SubmittedLogin({ passkey: false }))],
                model.step === "email" ? emailStep(model, h) : codeStep(model, h),
              ),
          model.error === null ? null : h.p([h.Class("login-error")], [model.error]),
        ],
      ),
    ],
  );
