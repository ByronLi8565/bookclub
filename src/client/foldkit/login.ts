import { Effect, Schema } from "effect";
import { Command, Dom, type Update } from "foldkit";
import type { Attribute, Html, HtmlBuilder } from "foldkit/html";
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

const LoginForm = {
  step: Schema.Literals(["email", "password", "code", "done"]),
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
const LoginField = Schema.Literals(["email", "password", "code"]);
export const ChangedLoginField = m("ChangedLoginField", {
  field: LoginField,
  value: Schema.String,
});
export const ChoseLoginStep = m("ChoseLoginStep", { step: LoginField });
const FocusedLoginField = m("FocusedLoginField");
export const SubmittedLogin = m("SubmittedLogin", { passkey: Schema.Boolean });
export const SentLoginCode = m("SentLoginCode");
export const FailedLogin = m("FailedLogin", { error: Schema.String });

const LoginMessage = Schema.Union([
  ChangedLoginField,
  ChoseLoginStep,
  FocusedLoginField,
  SubmittedLogin,
  SentLoginCode,
  FailedLogin,
]);
export type LoginMessage = typeof LoginMessage.Type;
export const isLoginMessage = tagGuard(LoginMessage);

/** Only a server that never answered falls back to the identity this device cached. */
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

/** Asked with an email alone the server mails a code and answers with no content,
 *  except that a dev worker signs the reader in outright. */
const signIn = ({ step, email, password, code }: typeof SignIn.Type) =>
  Effect.gen(function* () {
    const { auth } = yield* bookclubClient;
    if (step === "code") return (yield* auth.verify({ payload: { email, code } })).body;
    if (step === "password")
      return (yield* auth.passwordLogin({ payload: { email, password } })).body;
    return (yield* auth.start({ payload: { email } }))?.body;
  });

export const SubmitLogin = Command.define("SubmitLogin", {
  args: SignIn.fields,
  messages: [LoadedSession, SentLoginCode, FailedLogin],
  execute: (form) =>
    Effect.gen(function* () {
      const session = yield* form.passkey ? passkeyLogin(form.email) : signIn(form);
      if (session === undefined) return SentLoginCode();
      yield* Effect.promise(() => setSessionToken(session.token ?? null));
      rememberSessionUser(session.user);
      return LoadedSession({ user: session.user });
    }).pipe(Effect.catch((error) => Effect.succeed(FailedLogin({ error: apiErrorCode(error) })))),
});

const FocusLoginField = Command.define("FocusLoginField", {
  args: { field: LoginField },
  messages: [FocusedLoginField],
  execute: ({ field }) =>
    Dom.focus(`#login-${field}`).pipe(Effect.ignore, Effect.as(FocusedLoginField())),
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
    case "ChoseLoginStep": {
      const { step } = message;
      return [
        { ...model, step, password: "", code: "", error: null },
        [FocusLoginField({ field: step })],
      ];
    }
    case "FocusedLoginField":
      return [model, []];
    case "SubmittedLogin": {
      const { step, email, password, code } = model;
      if (model.busy) return [model, []];
      // The server looks up an account's passkeys by its email.
      if (message.passkey && email === "") return [model, [FocusLoginField({ field: "email" })]];
      return [
        { ...model, busy: true, error: null },
        [SubmitLogin({ step, email, password, code, passkey: message.passkey })],
      ];
    }
    case "SentLoginCode":
      return [{ ...model, step: "code", busy: false }, [FocusLoginField({ field: "code" })]];
    case "FailedLogin":
      return [{ ...model, busy: false, error: loginErrorMessage(message.error) }, []];
  }
};

const SUBMITS = { email: "email me a code", password: "sign in", code: "sign in" };

/** The form itself, for a page to hold as well as the dialog. */
export const loginFormView = <Message>(
  model: LoginModel,
  h: HtmlBuilder<Message | LoginMessage>,
): Html => {
  const { step } = model;
  if (step === "done")
    return h.p([h.Class("modal-success"), h.Role("status")], ["\u2713 Signed in"]);

  const field = (
    name: typeof LoginField.Type,
    label: string,
    attributes: readonly Attribute<Message | LoginMessage>[],
  ): Html =>
    h.label(
      [h.Key(name)],
      [
        h.span([], [label]),
        h.input([
          h.Id(`login-${name}`),
          h.Required(true),
          h.Value(model[name]),
          h.OnInput((value) => ChangedLoginField({ field: name, value })),
          ...attributes,
        ]),
      ],
    );
  const choice = (label: string, onClick: LoginMessage, className?: string): Html =>
    buttonView<Message | LoginMessage>(h, { className, disabled: model.busy, onClick }, [label]);

  return h.form(
    [h.Class("login-form"), h.AriaLabel("sign in"), h.OnSubmit(SubmittedLogin({ passkey: false }))],
    [
      step === "code"
        ? field("code", `Code sent to ${model.email}`, [
            h.Type("text"),
            h.InputMode("numeric"),
            h.Autocomplete("one-time-code"),
          ])
        : field("email", "Email", [
            h.Type("email"),
            // `webauthn` is what offers a passkey from the browser's own autofill.
            h.Autocomplete("username webauthn"),
          ]),
      step === "password"
        ? field("password", "Password", [h.Type("password"), h.Autocomplete("current-password")])
        : null,
      model.error === null ? null : h.p([h.Class("login-error"), h.Role("alert")], [model.error]),
      h.button(
        [h.Type("submit"), h.Class("primary-button"), h.Disabled(model.busy)],
        [SUBMITS[step]],
      ),
      step === "code"
        ? choice(
            "use a different email",
            ChoseLoginStep({ step: "email" }),
            "login-link plain-button",
          )
        : h.div(
            [h.Class("login-choices")],
            [
              step === "email"
                ? choice("use a password", ChoseLoginStep({ step: "password" }))
                : choice("use a code", ChoseLoginStep({ step: "email" })),
              passkeysSupported()
                ? choice("use a passkey", SubmittedLogin({ passkey: true }))
                : null,
            ],
          ),
    ],
  );
};

export const loginView = <Message>(
  model: LoginModel,
  h: HtmlBuilder<Message | LoginMessage | typeof DismissedLogin.Type>,
): Html =>
  modalView<Message | LoginMessage | typeof DismissedLogin.Type>(
    { title: "sign in", onClose: DismissedLogin() },
    h,
    [h.div([h.Class("modal-body")], [loginFormView(model, h)])],
  );
