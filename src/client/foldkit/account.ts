import { Effect, Schema } from "effect";
import { Command, type Update } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { ts } from "foldkit/schema";
import { PasskeyInfo } from "../../shared/types/passkeys.ts";
import { passkeysSupported, registerPasskey } from "../logic/auth/authClient.ts";
import { apiErrorCode } from "../logic/net/failure.ts";
import { bookclubClient, requestApi } from "../logic/net/bookclubClient.ts";
import { buttonView } from "./button.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import { type RaisedToast, errorToast, infoToast } from "./toast.ts";

const SignInMethods = Schema.Struct({
  passkeys: Schema.Array(PasskeyInfo),
  hasPassword: Schema.Boolean,
});

export const AccountModel = Schema.Struct({
  /** Read again on every visit and after every change, and null until then:
   *  acting on a stale list could remove the wrong one. */
  methods: Schema.NullOr(SignInMethods),
  failed: Schema.Boolean,
  busy: Schema.Boolean,
  passkeyLabel: Schema.String,
  currentPassword: Schema.String,
  newPassword: Schema.String,
});
type AccountModel = typeof AccountModel.Type;

export const initialAccountModel = (): AccountModel => ({
  methods: null,
  failed: false,
  busy: false,
  passkeyLabel: "",
  currentPassword: "",
  newPassword: "",
});

const AddPasskey = ts("AddPasskey", { label: Schema.String });
const RemovePasskey = ts("RemovePasskey", { id: Schema.String });
const SetPassword = ts("SetPassword", {
  password: Schema.String,
  currentPassword: Schema.optionalKey(Schema.String),
});
const RemovePassword = ts("RemovePassword", { currentPassword: Schema.String });
const AccountChange = Schema.Union([AddPasskey, RemovePasskey, SetPassword, RemovePassword]);

export const LoadedSignInMethods = m("LoadedSignInMethods", {
  userId: Schema.String,
  methods: Schema.NullOr(SignInMethods),
});
const ChangedAccountField = m("ChangedAccountField", {
  field: Schema.Literals(["passkeyLabel", "currentPassword", "newPassword"]),
  value: Schema.String,
});
const RequestedAccountChange = m("RequestedAccountChange", { change: AccountChange });
const SettledAccountChange = m("SettledAccountChange", {
  change: AccountChange,
  error: Schema.NullOr(Schema.String),
});

const AccountMessage = Schema.Union([
  LoadedSignInMethods,
  ChangedAccountField,
  RequestedAccountChange,
  SettledAccountChange,
]);
export type AccountMessage = typeof AccountMessage.Type;
export const isAccountMessage = tagGuard(AccountMessage);

const ERRORS = new Map([
  ["weak_password", "Password must be at least 8 characters."],
  ["bad_current", "Current password is incorrect."],
  ["passkey_cancelled", "Passkey setup was cancelled."],
  ["verification_failed", "Couldn't register that passkey. Try again."],
  ["challenge_expired", "That took too long. Try again."],
  ["unauthenticated", "Please sign in again."],
]);

const LoadSignInMethods = Command.define("LoadSignInMethods", {
  args: { userId: Schema.String },
  messages: [LoadedSignInMethods],
  execute: ({ userId }) =>
    requestApi(
      (client) => client.auth.passkeys({}),
      ({ passkeys, hasPassword }) =>
        LoadedSignInMethods({ userId, methods: { passkeys, hasPassword } }),
      () => LoadedSignInMethods({ userId, methods: null }),
    ),
});

const applyChange = (change: typeof AccountChange.Type) =>
  Effect.gen(function* () {
    const { auth } = yield* bookclubClient;
    switch (change._tag) {
      case "AddPasskey":
        return yield* registerPasskey(change.label);
      case "RemovePasskey":
        return yield* auth.removePasskey({ params: { id: change.id } });
      case "SetPassword": {
        const { _tag, ...payload } = change;
        return yield* auth.setPassword({ payload });
      }
      case "RemovePassword":
        return yield* auth.removePassword({ payload: { currentPassword: change.currentPassword } });
    }
  });

const ChangeAccount = Command.define("ChangeAccount", {
  args: { change: AccountChange },
  messages: [SettledAccountChange],
  execute: ({ change }) =>
    applyChange(change).pipe(
      Effect.as(SettledAccountChange({ change, error: null })),
      Effect.catch((error) =>
        Effect.succeed(SettledAccountChange({ change, error: apiErrorCode(error) })),
      ),
    ),
});

type Fold = Update.Return<AccountModel, AccountMessage | typeof RaisedToast.Type>;

export const loadAccount = (model: AccountModel, userId: string): Fold => [
  { ...model, methods: null, failed: false },
  [LoadSignInMethods({ userId })],
];

const settledToast = ({ change, error }: typeof SettledAccountChange.Type) => {
  if (error !== null)
    return errorToast(
      change._tag === "AddPasskey" ? "Passkey failed" : "Account",
      ERRORS.get(error) ?? "Something went wrong. Try again.",
    );
  switch (change._tag) {
    case "AddPasskey":
      return null;
    case "RemovePasskey":
      return infoToast("Passkey", "That passkey is gone.");
    case "SetPassword":
      return infoToast("Password saved", "You can now sign in with your password.");
    case "RemovePassword":
      return infoToast("Password removed", "You'll sign in with a code or passkey.");
  }
};

export const updateAccount = (
  model: AccountModel,
  message: AccountMessage,
  userId: string,
): Fold => {
  switch (message._tag) {
    case "LoadedSignInMethods":
      if (message.userId !== userId) return [model, []];
      return message.methods === null
        ? [
            { ...model, failed: true },
            [errorToast("Account", "Couldn't load your sign-in methods.")],
          ]
        : [{ ...model, methods: message.methods }, []];
    case "ChangedAccountField":
      return [{ ...model, [message.field]: message.value }, []];
    case "RequestedAccountChange":
      return model.busy
        ? [model, []]
        : [{ ...model, busy: true }, [ChangeAccount({ change: message.change })]];
    case "SettledAccountChange": {
      const toast = settledToast(message);
      const toasts = toast === null ? [] : [toast];
      if (message.error !== null) return [{ ...model, busy: false }, toasts];
      const [reloading, commands] = loadAccount(initialAccountModel(), userId);
      return [reloading, [...commands, ...toasts]];
    }
  }
};

const itemView = <Message>(
  heading: string,
  description: string | null,
  controls: readonly (Html | null)[],
  h: HtmlBuilder<Message | AccountMessage>,
): Html =>
  h.section(
    [h.Class("settings-item settings-item--stacked")],
    [
      h.div(
        [h.Class("settings-item-text")],
        [
          h.h2([h.Class("settings-item-head")], [heading]),
          description === null ? null : h.p([h.Class("settings-item-desc")], [description]),
        ],
      ),
      ...controls,
    ],
  );

const passkeyControls = <Message>(
  model: AccountModel,
  passkeys: readonly PasskeyInfo[],
  h: HtmlBuilder<Message | AccountMessage>,
): readonly (Html | null)[] => [
  passkeys.length === 0
    ? null
    : h.ul(
        [h.Class("account-passkey-list")],
        passkeys.map(({ id, label }) =>
          h.li(
            [h.Key(id), h.Class("account-passkey")],
            [
              h.span([h.Class("account-passkey-label truncate")], [label]),
              buttonView(
                h,
                {
                  className: "login-link plain-button",
                  title: "Remove this passkey",
                  onClick: RequestedAccountChange({ change: RemovePasskey({ id }) }),
                },
                ["remove"],
              ),
            ],
          ),
        ),
      ),
  h.div(
    [h.Class("account-passkey-add")],
    [
      h.input([
        h.Type("text"),
        h.AriaLabel("Passkey name"),
        h.Placeholder("passkey name (optional)"),
        h.Value(model.passkeyLabel),
        h.OnInput((value) => ChangedAccountField({ field: "passkeyLabel", value })),
      ]),
      buttonView(
        h,
        {
          className: "settings-action",
          title: "Add a passkey",
          disabled: model.busy,
          onClick: RequestedAccountChange({
            change: AddPasskey({ label: model.passkeyLabel.trim() || "Passkey" }),
          }),
        },
        ["add passkey"],
      ),
    ],
  ),
];

const passwordForm = <Message>(
  { busy, currentPassword, newPassword }: AccountModel,
  hasPassword: boolean,
  h: HtmlBuilder<Message | AccountMessage>,
): Html =>
  h.form(
    [
      h.Class("account-password-form"),
      h.OnSubmit(
        RequestedAccountChange({
          change: SetPassword(
            hasPassword ? { password: newPassword, currentPassword } : { password: newPassword },
          ),
        }),
      ),
    ],
    [
      hasPassword
        ? h.input([
            h.Type("password"),
            h.Autocomplete("current-password"),
            h.AriaLabel("Current password"),
            h.Placeholder("current password"),
            h.Value(currentPassword),
            h.OnInput((value) => ChangedAccountField({ field: "currentPassword", value })),
          ])
        : null,
      h.input([
        h.Type("password"),
        h.Autocomplete("new-password"),
        h.AriaLabel("New password"),
        h.Placeholder(hasPassword ? "new password" : "password"),
        h.Value(newPassword),
        h.OnInput((value) => ChangedAccountField({ field: "newPassword", value })),
      ]),
      h.button(
        [
          h.Type("submit"),
          h.Class("settings-action"),
          h.Title(hasPassword ? "Change password" : "Set password"),
          h.Disabled(busy || newPassword === "" || (hasPassword && currentPassword === "")),
        ],
        [hasPassword ? "change" : "set password"],
      ),
      hasPassword
        ? buttonView(
            h,
            {
              className: "login-link plain-button",
              title: "Remove password",
              disabled: busy || currentPassword === "",
              onClick: RequestedAccountChange({ change: RemovePassword({ currentPassword }) }),
            },
            ["remove"],
          )
        : null,
    ],
  );

export const accountView = <Message>(
  model: AccountModel,
  h: HtmlBuilder<Message | AccountMessage>,
): readonly Html[] => {
  if (model.failed)
    return [
      h.p(
        [h.Class("settings-item-desc"), h.Role("status")],
        ["Couldn't load your sign-in methods."],
      ),
    ];
  if (model.methods === null) return [loadingView(h, "loading--settings-detail")];
  const { passkeys, hasPassword } = model.methods;
  return [
    itemView(
      "Passkeys",
      "Sign in with Face ID, Touch ID, or a security key.",
      passkeysSupported()
        ? passkeyControls(model, passkeys, h)
        : [h.p([h.Class("settings-item-desc")], ["This browser doesn't support passkeys."])],
      h,
    ),
    itemView("Password", null, [passwordForm(model, hasPassword, h)], h),
  ];
};
