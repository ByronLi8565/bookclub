import { Effect, Schema } from "effect";
import { Command, type Update } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { requestApi } from "../logic/net/bookclubClient.ts";
import { buttonView } from "./button.ts";
import { confirmRowView } from "./confirmRow.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalView } from "./modal.ts";
import { RaisedToast, errorToast, infoToast } from "./toast.ts";

const InvitedTo = { groupRef: Schema.String, sourceId: Schema.optionalKey(Schema.String) };

export const InviteModel = Schema.Struct({
  to: Schema.Struct(InvitedTo),
  link: Schema.NullOr(Schema.String),
  email: Schema.String,
  busy: Schema.Boolean,
  rotating: Schema.Boolean,
  copied: Schema.Boolean,
  confirmingRotation: Schema.Boolean,
});
export type InviteModel = typeof InviteModel.Type;

export const initialInviteModel = (to: InviteModel["to"]): InviteModel => ({
  to,
  link: null,
  email: "",
  busy: false,
  rotating: false,
  copied: false,
  confirmingRotation: false,
});

export const OpenedInvite = m("OpenedInvite", InvitedTo);
export const LoadedInviteLink = m("LoadedInviteLink", {
  groupRef: Schema.String,
  link: Schema.NullOr(Schema.String),
});
const FailedInviteLinkRotation = m("FailedInviteLinkRotation", { groupRef: Schema.String });
export const ChangedInviteEmail = m("ChangedInviteEmail", { email: Schema.String });
export const SubmittedInvite = m("SubmittedInvite");
export const SettledInvite = m("SettledInvite", {
  groupRef: Schema.String,
  email: Schema.String,
  sent: Schema.Boolean,
});
export const RequestedLinkCopy = m("RequestedLinkCopy");
const ShowedLinkCopied = m("ShowedLinkCopied", { copied: Schema.Boolean });
const AskedLinkRotation = m("AskedLinkRotation", { asking: Schema.Boolean });
const RotatedInviteLink = m("RotatedInviteLink");

const InviteMessage = Schema.Union([
  OpenedInvite,
  LoadedInviteLink,
  FailedInviteLinkRotation,
  ChangedInviteEmail,
  SubmittedInvite,
  SettledInvite,
  RequestedLinkCopy,
  ShowedLinkCopied,
  AskedLinkRotation,
  RotatedInviteLink,
]);
export type InviteMessage = typeof InviteMessage.Type;

export const isInviteMessage = tagGuard(InviteMessage);

/** A second invite while the first is in flight would send it twice, and one sent
 *  mid-rotation could carry the retired link. */
const canSendInvite = (model: InviteModel): boolean =>
  !model.busy && !model.rotating && model.email !== "";

const LoadInviteLink = Command.define("LoadInviteLink", {
  args: { ...InvitedTo, rotate: Schema.Boolean },
  messages: [LoadedInviteLink, FailedInviteLinkRotation],
  execute: ({ groupRef, rotate, ...source }) =>
    requestApi(
      (client) =>
        client.groups.inviteLink({
          params: { groupRef },
          query: rotate ? { rotate: "1", ...source } : source,
        }),
      ({ link }) => LoadedInviteLink({ groupRef, link }),
      () =>
        rotate
          ? FailedInviteLinkRotation({ groupRef })
          : LoadedInviteLink({ groupRef, link: null }),
    ),
});

const SendInvite = Command.define("SendInvite", {
  args: { ...InvitedTo, email: Schema.String },
  messages: [SettledInvite],
  execute: ({ groupRef, ...payload }) => {
    const settled = (sent: boolean) => () =>
      SettledInvite({ groupRef, email: payload.email, sent });
    return requestApi(
      (client) => client.groups.invite({ params: { groupRef }, payload }),
      settled(true),
      settled(false),
    );
  },
});

const CopyInviteLink = Command.define("CopyInviteLink", {
  args: { link: Schema.String },
  messages: [ShowedLinkCopied, RaisedToast],
  execute: ({ link }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(link)).pipe(
      Effect.as(ShowedLinkCopied({ copied: true })),
      Effect.orElseSucceed(() =>
        RaisedToast({ type: "error", title: "Copy failed", message: link }),
      ),
    ),
});

const ForgetLinkCopied = Command.define("ForgetLinkCopied", {
  messages: [ShowedLinkCopied],
  execute: Effect.sleep("1500 millis").pipe(Effect.as(ShowedLinkCopied({ copied: false }))),
});

export const updateInvite = (
  model: InviteModel,
  message: InviteMessage,
): Update.Return<InviteModel, InviteMessage | typeof RaisedToast.Type> => {
  switch (message._tag) {
    case "OpenedInvite": {
      const { _tag, ...to } = message;
      return [initialInviteModel(to), [LoadInviteLink({ ...to, rotate: false })]];
    }
    case "LoadedInviteLink":
      return message.groupRef === model.to.groupRef
        ? [
            { ...model, link: message.link, rotating: false },
            message.link === null ? [errorToast("Failed", "Couldn't load the invite link.")] : [],
          ]
        : [model, []];
    case "FailedInviteLinkRotation":
      return [
        message.groupRef === model.to.groupRef ? { ...model, rotating: false } : model,
        [errorToast("Failed", "Couldn't replace the link.")],
      ];
    case "ChangedInviteEmail":
      return [{ ...model, email: message.email }, []];
    case "SubmittedInvite":
      return canSendInvite(model)
        ? [{ ...model, busy: true }, [SendInvite({ ...model.to, email: model.email })]]
        : [model, []];
    case "SettledInvite": {
      const { groupRef, sent, email } = message;
      return [
        groupRef === model.to.groupRef
          ? { ...model, busy: false, email: sent ? "" : model.email }
          : model,
        [
          sent
            ? infoToast("Invite sent", `Invited ${email}.`)
            : errorToast("Invite failed", "Couldn't send that invite."),
        ],
      ];
    }
    case "RequestedLinkCopy":
      return [model, model.link === null ? [] : [CopyInviteLink({ link: model.link })]];
    case "ShowedLinkCopied":
      return [{ ...model, copied: message.copied }, message.copied ? [ForgetLinkCopied()] : []];
    case "AskedLinkRotation":
      return [{ ...model, confirmingRotation: message.asking }, []];
    case "RotatedInviteLink":
      return [
        { ...model, rotating: true, confirmingRotation: false },
        [LoadInviteLink({ ...model.to, rotate: true })],
      ];
  }
};

export const inviteControlsView = <Message>(
  model: InviteModel,
  h: HtmlBuilder<Message | InviteMessage>,
): readonly Html[] => [
  h.form(
    [h.Class("invite-form"), h.OnSubmit(SubmittedInvite())],
    [
      h.label([h.For("invite-email")], ["Invite by email"]),
      h.div(
        [h.Class("joined-field")],
        [
          h.input([
            h.Id("invite-email"),
            h.Type("email"),
            h.Value(model.email),
            h.OnInput((email) => ChangedInviteEmail({ email })),
          ]),
          h.button(
            [h.Type("submit"), h.Class("primary-button"), h.Disabled(!canSendInvite(model))],
            ["Send invite"],
          ),
        ],
      ),
    ],
  ),
  h.div(
    [h.Class("invite-share")],
    [
      buttonView(h, { disabled: model.link === null, onClick: RequestedLinkCopy() }, [
        model.copied ? "Copied" : "Copy link",
      ]),
      buttonView(
        h,
        {
          className: "text-button",
          disabled: model.busy || model.rotating,
          onClick: AskedLinkRotation({ asking: !model.confirmingRotation }),
          attributes: [h.AriaExpanded(model.confirmingRotation)],
        },
        ["Replace link"],
      ),
      model.confirmingRotation
        ? confirmRowView<Message | InviteMessage>(h, {
            className: "delete-confirm invite-confirm",
            ariaLabel: "Confirm replacing the link",
            prompt: ["The current link will stop working."],
            cancel: { title: "Cancel", message: AskedLinkRotation({ asking: false }) },
            confirm: {
              title: "Replace link",
              message: RotatedInviteLink(),
              disabled: model.busy || model.rotating,
            },
          })
        : null,
    ],
  ),
];

export const inviteView = <Message>(
  model: InviteModel,
  { clubName, onClose }: { readonly clubName: string; readonly onClose: Message },
  h: HtmlBuilder<Message | InviteMessage>,
): Html =>
  modalView<Message | InviteMessage>({ title: `Invite to ${clubName}`, onClose }, h, [
    h.div([h.Class("modal-foot")], inviteControlsView(model, h)),
  ]);
