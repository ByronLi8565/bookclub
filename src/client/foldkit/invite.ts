import { Effect, Schema } from "effect";
import { Command, type Update } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { requestApi } from "../logic/net/bookclubClient.ts";
import { buttonView } from "./button.ts";
import { strokeIcon } from "./icons.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalView } from "./modal.ts";
import { RaisedToast, errorToast, infoToast } from "./toast.ts";

/** The club an invite is to, and the book open when it was sent. */
const InvitedTo = { groupRef: Schema.String, sourceId: Schema.optionalKey(Schema.String) };

export const InviteModel = Schema.Struct({
  to: Schema.Struct(InvitedTo),
  link: Schema.NullOr(Schema.String),
  linkLoading: Schema.Boolean,
  email: Schema.String,
  busy: Schema.Boolean,
  rotating: Schema.Boolean,
  copied: Schema.Boolean,
});
export type InviteModel = typeof InviteModel.Type;

export const initialInviteModel = (to: InviteModel["to"]): InviteModel => ({
  to,
  link: null,
  linkLoading: true,
  email: "",
  busy: false,
  rotating: false,
  copied: false,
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
const RequestedLinkCopy = m("RequestedLinkCopy");
const ShowedLinkCopied = m("ShowedLinkCopied", { copied: Schema.Boolean });
export const RotatedInviteLink = m("RotatedInviteLink");

const InviteMessage = Schema.Union([
  OpenedInvite,
  LoadedInviteLink,
  FailedInviteLinkRotation,
  ChangedInviteEmail,
  SubmittedInvite,
  SettledInvite,
  RequestedLinkCopy,
  ShowedLinkCopied,
  RotatedInviteLink,
]);
export type InviteMessage = typeof InviteMessage.Type;

export const isInviteMessage = tagGuard(InviteMessage);

/** A second invite while the first is in flight would send it twice, and one sent
 *  mid-rotation could carry the retired link. */
const canSendInvite = (model: InviteModel): boolean =>
  !model.busy && !model.rotating && model.email !== "";

/** The endpoint mints a link on first ask and replaces it when rotating. */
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
        RaisedToast({ type: "error", title: "Copy failed", message: "Couldn't copy the link." }),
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
        ? [{ ...model, link: message.link, linkLoading: false, rotating: false }, []]
        : [model, []];
    case "FailedInviteLinkRotation":
      return [
        message.groupRef === model.to.groupRef ? { ...model, rotating: false } : model,
        [errorToast("Failed", "Couldn't regenerate the link.")],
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
    case "RotatedInviteLink":
      return [{ ...model, rotating: true }, [LoadInviteLink({ ...model.to, rotate: true })]];
  }
};

const copyIcon = <Message>(h: HtmlBuilder<Message>): Html =>
  strokeIcon(
    h,
    "2",
    [
      h.rect([h.X("9"), h.Y("9"), h.Width("11"), h.Height("11"), h.Rx("1")], []),
      h.path([h.D("M5 15V5a1 1 0 0 1 1-1h10")], []),
    ],
    "16",
  );

const rotateIcon = <Message>(h: HtmlBuilder<Message>): Html =>
  strokeIcon(
    h,
    "2",
    [h.path([h.D("M21 12a9 9 0 1 1-3-6.7")], []), h.path([h.D("M21 3v5h-5")], [])],
    "16",
  );

const checkIcon = <Message>(h: HtmlBuilder<Message>): Html =>
  strokeIcon(h, "2", [h.path([h.D("M20 6 9 17l-5-5")], [])], "16");

export const inviteControlsView = <Message>(
  model: InviteModel,
  children: readonly Html[],
  h: HtmlBuilder<Message | InviteMessage>,
): readonly Html[] => {
  const shownLink = model.link?.replace(/^https?:\/\//u, "") ?? "";

  return [
    h.form(
      [h.OnSubmit(SubmittedInvite())],
      [
        h.input([
          h.Type("email"),
          h.AriaLabel("Invitee email"),
          h.Placeholder("invite by email"),
          h.Value(model.email),
          h.OnInput((email) => ChangedInviteEmail({ email })),
        ]),
        h.button(
          [
            h.Type("submit"),
            h.Class("primary"),
            h.Disabled(!canSendInvite(model)),
            h.Title("Send invite"),
          ],
          ["send invite"],
        ),
      ],
    ),
    ...children,
    h.div(
      [h.Class("invite-share")],
      [
        h.p([h.Class("modal-note")], ["Invite with link:"]),
        model.linkLoading
          ? loadingView(h, "loading--invite-link")
          : h.div(
              [h.Class("invite-link")],
              [
                h.input([
                  h.Type("text"),
                  h.Readonly(true),
                  h.Value(shownLink),
                  h.AriaLabel("invite link"),
                ]),
                buttonView(
                  h,
                  {
                    className: "invite-icon icon-button",
                    title: model.copied ? "Copied" : "Copy link",
                    ariaLabel: "copy link",
                    disabled: model.link === null,
                    onClick: RequestedLinkCopy(),
                  },
                  [model.copied ? checkIcon(h) : copyIcon(h)],
                ),
                buttonView(
                  h,
                  {
                    className: "invite-icon icon-button",
                    title: "Regenerate link",
                    ariaLabel: "regenerate link",
                    disabled: model.busy || model.rotating,
                    onClick: RotatedInviteLink(),
                  },
                  [rotateIcon(h)],
                ),
              ],
            ),
      ],
    ),
  ];
};

export const inviteView = <Message>(
  model: InviteModel,
  { clubName, onClose }: { readonly clubName: string; readonly onClose: Message },
  h: HtmlBuilder<Message | InviteMessage>,
): Html =>
  modalView<Message | InviteMessage>(
    { title: `invite to ${clubName}`, className: "modal--invite", onClose },
    h,
    [h.div([h.Class("modal-body")], inviteControlsView(model, [], h))],
  );
