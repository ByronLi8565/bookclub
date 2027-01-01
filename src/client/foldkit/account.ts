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
import { confirmView } from "./confirm.ts";
import { fieldView, joinedFieldView } from "./field.ts";
import { emptyView, rowsView, rowTextView } from "./rows.ts";
import { settingsItemView } from "./settingsItem.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import { type RaisedToast, errorToast, infoToast } from "./toast.ts";

const SignInMethods = Schema.Struct({
  passkeys: Schema.Array(PasskeyInfo),
  hasPassword: Schema.Boolean,
});

const AddPasskey = ts("AddPasskey", { label: Schema.String });
const RemovePasskey = ts("RemovePasskey", { id: Schema.String });
const SetPassword = ts("SetPassword", {
  password: Schema.String,
  currentPassword: Schema.optionalKey(Schema.String),
});
const RemovePassword = ts("RemovePassword", { currentPassword: Schema.String });
const Removal = Schema.Union([RemovePasskey, RemovePassword]);
const AccountChange = Schema.Union([AddPasskey, SetPassword, Removal]);

export const AccountModel = Schema.Struct({
  /** Read again on every visit and after every change, and null until then:
   *  acting on a stale list could remove the wrong one. */
  methods: Schema.NullOr(SignInMethods),
  failed: Schema.Boolean,
  busy: Schema.Boolean,
  /** What is being asked about before it is removed. */
  removing: Schema.NullOr(Removal),
  passkeyLabel: Schema.String,
  currentPassword: Schema.String,
  newPassword: Schema.String,
});
type AccountModel = typeof AccountModel.Type;

export const initialAccountModel = (): AccountModel => ({
  methods: null,
  failed: false,
  busy: false,
  removing: null,
  passkeyLabel: "",
  currentPassword: "",
  newPassword: "",
});

export const LoadedSignInMethods = m("LoadedSignInMethods", {
  userId: Schema.String,
  methods: Schema.NullOr(SignInMethods),
});
const ChangedAccountField = m("ChangedAccountField", {
  field: Schema.Literals(["passkeyLabel", "currentPassword", "newPassword"]),
  value: Schema.String,
});
const AskedRemoval = m("AskedRemoval", { removal: Schema.NullOr(Removal) });
const RequestedAccountChange = m("RequestedAccountChange", { change: AccountChange });
const SettledAccountChange = m("SettledAccountChange", {
  change: AccountChange,
  error: Schema.NullOr(Schema.String),
});

const AccountMessage = Schema.Union([
  LoadedSignInMethods,
  ChangedAccountField,
  AskedRemoval,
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
      return infoToast("Passkey removed");
    case "SetPassword":
      return infoToast("Password saved");
    case "RemovePassword":
      return infoToast("Password removed");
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
    case "AskedRemoval":
      return [{ ...model, removing: message.removal }, []];
    case "RequestedAccountChange":
      return model.busy
        ? [model, []]
        : [{ ...model, busy: true, removing: null }, [ChangeAccount({ change: message.change })]];
    case "SettledAccountChange": {
      const toast = settledToast(message);
      const toasts = toast === null ? [] : [toast];
      if (message.error !== null) return [{ ...model, busy: false }, toasts];
      const [reloading, commands] = loadAccount(initialAccountModel(), userId);
      return [reloading, [...commands, ...toasts]];
    }
  }
};

const removalView = <Message>(
  removal: typeof Removal.Type,
  prompt: string,
  action: string,
  h: HtmlBuilder<Message | AccountMessage>,
): Html =>
  confirmView<Message | AccountMessage>(h, {
    prompt,
    action,
    onConfirm: RequestedAccountChange({ change: removal }),
    onCancel: AskedRemoval({ removal: null }),
  });

const passkeyControls = <Message>(
  model: AccountModel,
  passkeys: readonly PasskeyInfo[],
  h: HtmlBuilder<Message | AccountMessage>,
): readonly (Html | null)[] => [
  passkeys.length === 0
    ? null
    : rowsView(
        h,
        passkeys.map(({ id, label }) =>
          h.li(
            [h.Key(id), h.Class("row")],
            [
              rowTextView(h, label),
              buttonView(
                h,
                {
                  look: "text",
                  title: "Remove this passkey",
                  disabled: model.busy,
                  onClick: AskedRemoval({ removal: RemovePasskey({ id }) }),
                },
                ["Remove"],
              ),
              model.removing?._tag === "RemovePasskey" && model.removing.id === id
                ? removalView(model.removing, `Remove ${label}?`, "Remove passkey", h)
                : null,
            ],
          ),
        ),
      ),
  h.form(
    [
      h.Class("settings-form"),
      h.OnSubmit(
        RequestedAccountChange({
          change: AddPasskey({ label: model.passkeyLabel.trim() || "Passkey" }),
        }),
      ),
    ],
    [
      joinedFieldView<Message | AccountMessage>(
        h,
        {
          label: "Passkey name",
          value: model.passkeyLabel,
          onInput: (value) => ChangedAccountField({ field: "passkeyLabel", value }),
          attributes: [h.Placeholder("Name (optional)")],
        },
        { text: "Add passkey", title: "Add a passkey", disabled: model.busy },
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
      h.Class("settings-form"),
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
        ? fieldView<Message | AccountMessage>(h, {
            label: "Current password",
            value: currentPassword,
            onInput: (value) => ChangedAccountField({ field: "currentPassword", value }),
            attributes: [
              h.Type("password"),
              h.Autocomplete("current-password"),
              h.Placeholder("Current password"),
            ],
          })
        : null,
      joinedFieldView<Message | AccountMessage>(
        h,
        {
          label: "New password",
          value: newPassword,
          onInput: (value) => ChangedAccountField({ field: "newPassword", value }),
          attributes: [
            h.Type("password"),
            h.Autocomplete("new-password"),
            h.Placeholder(hasPassword ? "New password" : "Password"),
          ],
        },
        {
          text: hasPassword ? "Change" : "Set password",
          title: hasPassword ? "Change password" : "Set password",
          disabled: busy || newPassword === "" || (hasPassword && currentPassword === ""),
        },
      ),
      hasPassword
        ? buttonView(
            h,
            {
              look: "text",
              title: "Remove password",
              disabled: busy || currentPassword === "",
              onClick: AskedRemoval({ removal: RemovePassword({ currentPassword }) }),
            },
            ["Remove"],
          )
        : null,
    ],
  );

export const accountView = <Message>(
  model: AccountModel,
  h: HtmlBuilder<Message | AccountMessage>,
): readonly Html[] => {
  if (model.failed) return [emptyView(h, "Couldn't load your sign-in methods")];
  if (model.methods === null) return [loadingView(h, "loading--settings-detail")];
  const { passkeys, hasPassword } = model.methods;
  return [
    settingsItemView(
      h,
      "Passkeys",
      passkeysSupported()
        ? passkeyControls(model, passkeys, h)
        : [emptyView(h, "Not supported by this browser")],
    ),
    settingsItemView(h, "Password", [
      passwordForm(model, hasPassword, h),
      model.removing?._tag === "RemovePassword"
        ? removalView(model.removing, "Remove your password?", "Remove password", h)
        : null,
    ]),
  ];
};
