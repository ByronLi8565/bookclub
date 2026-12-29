import { Effect, Schema } from "effect";
import { Command, type Update } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { groupUrlName, type GroupUrlParts } from "../../shared/groupUrls.ts";
import { bookclubClient } from "../logic/net/bookclubClient.ts";
import { buttonView } from "./button.ts";
import { strokeIcon } from "./icons.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalView } from "./modal.ts";

const COPIED_LABEL_MILLIS = 1500;

export const InviteModel = Schema.Struct({
  /** The club the link belongs to: a slow answer for the last one is dropped. */
  groupRef: Schema.NullOr(Schema.String),
  link: Schema.NullOr(Schema.String),
  linkLoading: Schema.Boolean,
  email: Schema.String,
  busy: Schema.Boolean,
  rotating: Schema.Boolean,
  copied: Schema.Boolean,
});
export type InviteModel = typeof InviteModel.Type;

export const initialInviteModel = (): InviteModel => ({
  groupRef: null,
  link: null,
  linkLoading: true,
  email: "",
  busy: false,
  rotating: false,
  copied: false,
});

/** Opening the modal, or switching clubs under it, starts the link over. */
export const OpenedInvite = m("OpenedInvite", {
  groupRef: Schema.String,
  sourceId: Schema.optionalKey(Schema.String),
});
export const LoadedInviteLink = m("LoadedInviteLink", {
  groupRef: Schema.String,
  link: Schema.NullOr(Schema.String),
});
export const ChangedInviteEmail = m("ChangedInviteEmail", { email: Schema.String });
export const SubmittedInvite = m("SubmittedInvite", {
  groupRef: Schema.String,
  sourceId: Schema.optionalKey(Schema.String),
});
export const SentInvite = m("SentInvite", { groupRef: Schema.String, email: Schema.String });
export const FailedInvite = m("FailedInvite", { groupRef: Schema.String });
export const CopiedInviteLink = m("CopiedInviteLink");
export const MarkedInviteLinkCopied = m("MarkedInviteLinkCopied");
export const FailedInviteLinkCopy = m("FailedInviteLinkCopy");
export const ClearedInviteLinkCopied = m("ClearedInviteLinkCopied");
export const RotatedInviteLink = m("RotatedInviteLink", {
  groupRef: Schema.String,
  sourceId: Schema.optionalKey(Schema.String),
});
export const FailedInviteLinkRotation = m("FailedInviteLinkRotation", { groupRef: Schema.String });

export const InviteMessage = Schema.Union([
  OpenedInvite,
  LoadedInviteLink,
  ChangedInviteEmail,
  SubmittedInvite,
  SentInvite,
  FailedInvite,
  CopiedInviteLink,
  MarkedInviteLinkCopied,
  FailedInviteLinkCopy,
  ClearedInviteLinkCopied,
  RotatedInviteLink,
  FailedInviteLinkRotation,
]);
export type InviteMessage = typeof InviteMessage.Type;

export const isInviteMessage = tagGuard(InviteMessage);

/** An invite needs an address, a second one while the first is in flight would
 *  send it twice, and one sent mid-rotation could carry the retired link. */
export const canSendInvite = (model: InviteModel): boolean =>
  !model.busy && !model.rotating && model.email !== "";

/**
 * The link endpoint mints one on first ask and replaces it when rotating, which
 * is why both are the same POST. A first load that fails leaves the club without
 * a link to show; a rotation that fails leaves the one already on screen alone.
 */
export const LoadInviteLink = Command.define("LoadInviteLink", {
  args: {
    groupRef: Schema.String,
    rotate: Schema.Boolean,
    sourceId: Schema.optionalKey(Schema.String),
  },
  messages: [LoadedInviteLink, FailedInviteLinkRotation],
  execute: ({ groupRef, rotate, ...source }) =>
    bookclubClient.pipe(
      Effect.flatMap((client) =>
        client.groups.inviteLink({
          params: { groupRef },
          query: rotate ? { rotate: "1", ...source } : source,
        }),
      ),
      Effect.map(({ link }) => LoadedInviteLink({ groupRef, link })),
      Effect.orElseSucceed(() =>
        rotate
          ? FailedInviteLinkRotation({ groupRef })
          : LoadedInviteLink({ groupRef, link: null }),
      ),
    ),
});

export const SendInvite = Command.define("SendInvite", {
  args: {
    groupRef: Schema.String,
    email: Schema.String,
    sourceId: Schema.optionalKey(Schema.String),
  },
  messages: [SentInvite, FailedInvite],
  execute: ({ groupRef, ...payload }) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.groups.invite({ params: { groupRef }, payload })),
      Effect.as(SentInvite({ groupRef, email: payload.email })),
      Effect.orElseSucceed(() => FailedInvite({ groupRef })),
    ),
});

export const CopyInviteLink = Command.define("CopyInviteLink", {
  args: { link: Schema.String },
  messages: [MarkedInviteLinkCopied, FailedInviteLinkCopy],
  execute: ({ link }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(link)).pipe(
      Effect.as(MarkedInviteLinkCopied()),
      Effect.orElseSucceed(() => FailedInviteLinkCopy()),
    ),
});

/** The button says "Copied" for a beat and then goes back to saying what it does. */
export const ForgetInviteLinkCopied = Command.define("ForgetInviteLinkCopied", {
  messages: [ClearedInviteLinkCopied],
  execute: Effect.sleep(`${COPIED_LABEL_MILLIS} millis`).pipe(Effect.as(ClearedInviteLinkCopied())),
});

export const updateInvite = (
  model: InviteModel,
  message: InviteMessage,
): Update.Return<InviteModel, InviteMessage> => {
  switch (message._tag) {
    case "OpenedInvite": {
      const { _tag, ...club } = message;
      return [
        { ...initialInviteModel(), groupRef: club.groupRef },
        [LoadInviteLink({ ...club, rotate: false })],
      ];
    }
    case "LoadedInviteLink":
      return message.groupRef === model.groupRef
        ? [{ ...model, link: message.link, linkLoading: false, rotating: false }, []]
        : [model, []];
    case "ChangedInviteEmail":
      return [{ ...model, email: message.email }, []];
    case "SubmittedInvite": {
      const { _tag, ...club } = message;
      return canSendInvite(model)
        ? [{ ...model, busy: true }, [SendInvite({ ...club, email: model.email })]]
        : [model, []];
    }
    case "SentInvite":
      return message.groupRef === model.groupRef
        ? [{ ...model, email: "", busy: false }, []]
        : [model, []];
    case "FailedInvite":
      return message.groupRef === model.groupRef ? [{ ...model, busy: false }, []] : [model, []];
    case "FailedInviteLinkRotation":
      return message.groupRef === model.groupRef
        ? [{ ...model, rotating: false }, []]
        : [model, []];
    case "CopiedInviteLink":
      return model.link === null ? [model, []] : [model, [CopyInviteLink({ link: model.link })]];
    case "MarkedInviteLinkCopied":
      return [{ ...model, copied: true }, [ForgetInviteLinkCopied()]];
    case "FailedInviteLinkCopy":
      return [model, []];
    case "ClearedInviteLinkCopied":
      return [{ ...model, copied: false }, []];
    case "RotatedInviteLink": {
      const { _tag, ...club } = message;
      return [
        // A rename since the modal opened gives the club a new reference.
        { ...model, groupRef: club.groupRef, rotating: true },
        [LoadInviteLink({ ...club, rotate: true })],
      ];
    }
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

export interface InviteViewContext<Message> {
  /** The club itself rather than a reference to it: the server resolves a club
   *  by the segment after the last `-`, so the reference is built here. */
  readonly group: GroupUrlParts & { readonly displayName: string };
  readonly sourceId?: string;
  readonly onClose: Message;
  /** React's `InviteControls` takes children between the email form and the
   *  share row; the club's settings page puts its roster there. */
  readonly children?: readonly Html[];
}

export const inviteControlsView = <Message>(
  model: InviteModel,
  { group, sourceId, children = [] }: Omit<InviteViewContext<Message>, "onClose">,
  h: HtmlBuilder<Message | InviteMessage>,
): readonly Html[] => {
  const groupRef = groupUrlName(group);
  const club = sourceId === undefined ? { groupRef } : { groupRef, sourceId };
  const shownLink = model.link === null ? "" : model.link.replace(/^https?:\/\//u, "");

  return [
    h.form(
      [h.OnSubmit(SubmittedInvite(club))],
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
                    onClick: CopiedInviteLink(),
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
                    onClick: RotatedInviteLink(club),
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
  context: InviteViewContext<Message>,
  h: HtmlBuilder<Message | InviteMessage>,
): Html =>
  modalView<Message | InviteMessage>(
    {
      title: `invite to ${context.group.displayName}`,
      className: "modal--invite",
      onClose: context.onClose,
    },
    h,
    [h.div([h.Class("modal-body")], inviteControlsView(model, context, h))],
  );
