import { Effect, Schema } from "effect";
import { Command, type Update } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { formatBytes } from "../../shared/format.ts";
import { GroupAction, permits } from "../../shared/groupPermissions.ts";
import { GroupImage } from "../../shared/http/groups.ts";
import {
  GroupRole,
  GroupRoleSchema,
  GroupSummary,
  RosterEntry,
  type SourceMeta,
} from "../../shared/types/groups.ts";
import { avatarImagePath } from "../../shared/types/profiles.ts";
import { downloadBook } from "../logic/groups/bookDownload.ts";
import { getCachedSource, putCachedSource } from "../logic/groups/sourceCache.ts";
import { downloadFile } from "../logic/files/browserDownload.ts";
import { requestApi } from "../logic/net/bookclubClient.ts";
import { isNative } from "../logic/net/api.ts";
import { buttonView } from "./button.ts";
import { confirmRowView } from "./confirmRow.ts";
import { toolIconView, trashIconView } from "./icons.ts";
import { type InviteMessage, type InviteModel, inviteControlsView } from "./invite.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalTabsView, modalView } from "./modal.ts";
import { radioMenuView } from "./radioMenu.ts";
import { sessionImageView } from "./sessionImage.ts";
import {
  type SettingsMessage,
  type SettingsModel,
  backupControlsView,
  counted,
} from "./settings.ts";
import { textSubmitView } from "./textSubmit.ts";
import { type RaisedToast, errorToast } from "./toast.ts";
import type { ChangedNoteAgentPresence } from "./resources/noteAgent.ts";

type OnlinePeers = (typeof ChangedNoteAgentPresence.Type)["peers"];

const RoleChange = Schema.Struct({ memberId: Schema.String, role: GroupRoleSchema });
const BookTools = Schema.Struct({
  sourceId: Schema.String,
  author: Schema.String,
  saving: Schema.Boolean,
});
/** Asked twice: a popover on the row, then a modal that wants the title typed out. */
const BookDelete = Schema.Struct({
  sourceId: Schema.String,
  title: Schema.String,
  typedTitle: Schema.NullOr(Schema.String),
});

const PresencePage = Schema.Literals(["people", "books", "images"]);

export const PresenceModel = Schema.Struct({
  groupRef: Schema.String,
  page: PresencePage,
  openRoleMenuId: Schema.NullOr(Schema.String),
  roleChange: Schema.NullOr(RoleChange),
  savingRole: Schema.Boolean,
  tools: Schema.NullOr(BookTools),
  bookDelete: Schema.NullOr(BookDelete),
  /** The book or image whose deletion is in flight. */
  deletingId: Schema.NullOr(Schema.String),
  downloadingSourceIds: Schema.Array(Schema.String),
  images: Schema.NullOr(Schema.Array(GroupImage)),
  imageError: Schema.NullOr(Schema.String),
  visibleImages: Schema.Array(Schema.String),
});
export type PresenceModel = typeof PresenceModel.Type;

export const initialPresenceModel = (groupRef = ""): PresenceModel => ({
  groupRef,
  page: "people",
  openRoleMenuId: null,
  roleChange: null,
  savingRole: false,
  tools: null,
  bookDelete: null,
  deletingId: null,
  downloadingSourceIds: [],
  images: null,
  imageError: null,
  visibleImages: [],
});

const OfClub = { groupRef: Schema.String };
const OfBook = { ...OfClub, sourceId: Schema.String };

export const OpenedPresence = m("OpenedPresence", OfClub);
const ChangedPresencePage = m("ChangedPresencePage", { page: PresencePage });
const ToggledRoleMenu = m("ToggledRoleMenu", { memberId: Schema.String });
const ChoseRoleChange = m("ChoseRoleChange", { roleChange: Schema.NullOr(RoleChange) });
const ConfirmedRoleChange = m("ConfirmedRoleChange");
export const ChangedMemberRole = m("ChangedMemberRole", {
  ...OfClub,
  members: Schema.Array(RosterEntry),
});
export const ChangedBookTools = m("ChangedBookTools", { tools: Schema.NullOr(BookTools) });
export const SubmittedBookAuthor = m("SubmittedBookAuthor");
export const SavedBookMetadata = m("SavedBookMetadata", { ...OfBook, group: GroupSummary });
const RequestedBookDownload = m("RequestedBookDownload", { sourceId: Schema.String });
export const CompletedBookDownload = m("CompletedBookDownload", OfBook);
const ChangedBookDelete = m("ChangedBookDelete", { bookDelete: Schema.NullOr(BookDelete) });
const SubmittedBookDelete = m("SubmittedBookDelete");
export const DeletedBook = m("DeletedBook", { ...OfClub, group: GroupSummary });

const FAILURES = {
  role: ["Role change failed", "Couldn't change that member's role."],
  author: ["Save failed", "Couldn't save that author."],
  delete: ["Delete failed", "Couldn't delete that book."],
  download: ["Download failed", "Couldn't download that book."],
} as const;
export const FailedClubChange = m("FailedClubChange", {
  ...OfClub,
  change: Schema.Literals(["role", "author", "delete", "download"]),
  sourceId: Schema.NullOr(Schema.String),
});

export const LoadedGroupImages = m("LoadedGroupImages", {
  ...OfClub,
  images: Schema.NullOr(Schema.Array(GroupImage)),
});
const ToggledImagePreview = m("ToggledImagePreview", { imageId: Schema.String });
const RequestedImageDelete = m("RequestedImageDelete", {
  imageId: Schema.String,
  index: Schema.Number,
});
export const DeletedGroupImage = m("DeletedGroupImage", { ...OfClub, imageId: Schema.String });
export const KeptGroupImage = m("KeptGroupImage", {
  ...OfClub,
  error: Schema.NullOr(Schema.String),
});

const PresenceMessage = Schema.Union([
  OpenedPresence,
  ChangedPresencePage,
  ToggledRoleMenu,
  ChoseRoleChange,
  ConfirmedRoleChange,
  ChangedMemberRole,
  ChangedBookTools,
  SubmittedBookAuthor,
  SavedBookMetadata,
  RequestedBookDownload,
  CompletedBookDownload,
  ChangedBookDelete,
  SubmittedBookDelete,
  DeletedBook,
  FailedClubChange,
  LoadedGroupImages,
  ToggledImagePreview,
  RequestedImageDelete,
  DeletedGroupImage,
  KeptGroupImage,
]);
export type PresenceMessage = typeof PresenceMessage.Type;

export const isPresenceMessage = tagGuard(PresenceMessage);

const SetMemberRole = Command.define("SetMemberRole", {
  args: { ...OfClub, ...RoleChange.fields },
  messages: [ChangedMemberRole, FailedClubChange],
  execute: ({ groupRef, memberId, role }) =>
    requestApi(
      (client) =>
        client.groups.setMemberRole({ params: { groupRef, memberId }, payload: { role } }),
      ({ members }) => ChangedMemberRole({ groupRef, members }),
      () => FailedClubChange({ groupRef, change: "role", sourceId: null }),
    ),
});

const LoadGroupImages = Command.define("LoadGroupImages", {
  args: OfClub,
  messages: [LoadedGroupImages],
  execute: ({ groupRef }) =>
    requestApi(
      (client) => client.groups.images({ params: { groupRef } }),
      ({ images }) => LoadedGroupImages({ groupRef, images }),
      () => LoadedGroupImages({ groupRef, images: null }),
    ),
});

const DeleteGroupImage = Command.define("DeleteGroupImage", {
  args: { ...OfClub, imageId: Schema.String, index: Schema.Number },
  messages: [DeletedGroupImage, KeptGroupImage],
  execute: ({ groupRef, imageId, index }) =>
    Effect.suspend(() =>
      globalThis.confirm(`Delete image ${index + 1} from this club and all notes?`)
        ? requestApi(
            (client) => client.groups.deleteImage({ params: { groupRef, imageId } }),
            () => DeletedGroupImage({ groupRef, imageId }),
            () => KeptGroupImage({ groupRef, error: "Could not delete image." }),
          )
        : Effect.succeed(KeptGroupImage({ groupRef, error: null })),
    ),
});

const DeleteGroupBook = Command.define("DeleteGroupBook", {
  args: OfBook,
  messages: [DeletedBook, FailedClubChange],
  execute: ({ groupRef, sourceId }) =>
    requestApi(
      (client) => client.groups.deleteBook({ params: { groupRef, sourceId } }),
      ({ group }) => DeletedBook({ groupRef, group }),
      () => FailedClubChange({ groupRef, change: "delete", sourceId }),
    ),
});

const UpdateBookMetadata = Command.define("UpdateBookMetadata", {
  args: { ...OfBook, author: Schema.NullOr(Schema.String) },
  messages: [SavedBookMetadata, FailedClubChange],
  execute: ({ groupRef, sourceId, author }) =>
    requestApi(
      (client) =>
        client.groups.updateBookMetadata({ params: { groupRef, sourceId }, payload: { author } }),
      ({ group }) => SavedBookMetadata({ groupRef, sourceId, group }),
      () => FailedClubChange({ groupRef, change: "author", sourceId }),
    ),
});

/** On the web the copy lands in the browser's downloads; natively the cache the
 *  reader opens from *is* the offline copy, so filling it is the whole job. */
const DownloadBookCopy = Command.define("DownloadBookCopy", {
  args: OfBook,
  messages: [CompletedBookDownload, FailedClubChange],
  execute: ({ groupRef, sourceId }) =>
    Effect.gen(function* () {
      let file = yield* Effect.tryPromise(() => getCachedSource(sourceId));
      if (file === null) {
        const downloaded = yield* downloadBook(groupRef, sourceId);
        yield* Effect.tryPromise(() => putCachedSource(sourceId, downloaded));
        file = downloaded;
      }
      if (!isNative) downloadFile(file);
      return CompletedBookDownload({ groupRef, sourceId });
    }).pipe(
      Effect.orElseSucceed(() => FailedClubChange({ groupRef, change: "download", sourceId })),
    ),
});

type Fold = Update.Return<PresenceModel, PresenceMessage | typeof RaisedToast.Type>;

const withoutDownload = (model: PresenceModel, sourceId: string | null): PresenceModel => ({
  ...model,
  downloadingSourceIds: model.downloadingSourceIds.filter((id) => id !== sourceId),
});

const settledFailure = (
  model: PresenceModel,
  { change, sourceId }: typeof FailedClubChange.Type,
): PresenceModel => {
  switch (change) {
    case "role":
      return { ...model, savingRole: false };
    case "author":
      return model.tools?.sourceId === sourceId
        ? { ...model, tools: { ...model.tools, saving: false } }
        : model;
    case "delete":
      return { ...model, deletingId: null };
    case "download":
      return withoutDownload(model, sourceId);
  }
};

export const updatePresence = (model: PresenceModel, message: PresenceMessage): Fold => {
  // Every other Message that names a club answers a Command, and an answer about
  // the club the reader has left says nothing about this one.
  const stale =
    message._tag !== "OpenedPresence" &&
    "groupRef" in message &&
    message.groupRef !== model.groupRef;
  if (message._tag === "FailedClubChange") {
    const [title, body] = FAILURES[message.change];
    return [stale ? model : settledFailure(model, message), [errorToast(title, body)]];
  }
  if (stale) return [model, []];
  switch (message._tag) {
    case "OpenedPresence":
      return [initialPresenceModel(message.groupRef), []];
    case "ChangedPresencePage":
      return [
        { ...model, page: message.page },
        message.page === "images" && model.images === null
          ? [LoadGroupImages({ groupRef: model.groupRef })]
          : [],
      ];
    case "ToggledRoleMenu":
      return [
        {
          ...model,
          openRoleMenuId: model.openRoleMenuId === message.memberId ? null : message.memberId,
        },
        [],
      ];
    case "ChoseRoleChange":
      return [{ ...model, openRoleMenuId: null, roleChange: message.roleChange }, []];
    case "ConfirmedRoleChange":
      return model.roleChange === null
        ? [model, []]
        : [
            { ...model, savingRole: true },
            [SetMemberRole({ groupRef: model.groupRef, ...model.roleChange })],
          ];
    case "ChangedMemberRole":
      return [{ ...model, savingRole: false, roleChange: null }, []];
    case "ChangedBookTools":
      return [{ ...model, tools: message.tools }, []];
    case "SubmittedBookAuthor": {
      const { tools, groupRef } = model;
      if (tools === null) return [model, []];
      const { sourceId, author } = tools;
      return [
        { ...model, tools: { ...tools, saving: true } },
        [UpdateBookMetadata({ groupRef, sourceId, author: author.trim() || null })],
      ];
    }
    case "SavedBookMetadata":
      // The editor may have moved to another book while the last one was saving.
      return [message.sourceId === model.tools?.sourceId ? { ...model, tools: null } : model, []];
    case "RequestedBookDownload":
      return [
        { ...model, downloadingSourceIds: [...model.downloadingSourceIds, message.sourceId] },
        [DownloadBookCopy({ groupRef: model.groupRef, sourceId: message.sourceId })],
      ];
    case "CompletedBookDownload":
      return [withoutDownload(model, message.sourceId), []];
    case "ChangedBookDelete":
      // A delete already in flight owns the modal until it settles.
      return [model.deletingId === null ? { ...model, bookDelete: message.bookDelete } : model, []];
    case "SubmittedBookDelete": {
      const { bookDelete, deletingId, groupRef } = model;
      if (bookDelete === null || bookDelete.typedTitle !== bookDelete.title || deletingId !== null)
        return [model, []];
      const { sourceId } = bookDelete;
      return [{ ...model, deletingId: sourceId }, [DeleteGroupBook({ groupRef, sourceId })]];
    }
    case "DeletedBook":
      return [{ ...model, deletingId: null, bookDelete: null }, []];
    case "LoadedGroupImages":
      return [
        {
          ...model,
          images: message.images,
          imageError: message.images === null ? "Could not load images." : null,
        },
        [],
      ];
    case "ToggledImagePreview":
      return [
        {
          ...model,
          visibleImages: model.visibleImages.includes(message.imageId)
            ? model.visibleImages.filter((id) => id !== message.imageId)
            : [...model.visibleImages, message.imageId],
        },
        [],
      ];
    case "RequestedImageDelete": {
      const { imageId, index } = message;
      return [
        { ...model, deletingId: imageId },
        [DeleteGroupImage({ groupRef: model.groupRef, imageId, index })],
      ];
    }
    case "DeletedGroupImage":
      return [
        {
          ...model,
          deletingId: null,
          images: model.images?.filter((image) => image.id !== message.imageId) ?? null,
          imageError: null,
        },
        [],
      ];
    case "KeptGroupImage":
      return [{ ...model, deletingId: null, imageError: message.error }, []];
  }
};

type PresencePerson = Omit<RosterEntry, "role"> & {
  readonly role: GroupRole;
  readonly isOnline: boolean;
};

/** The roster is who belongs, the socket is who is here, and whoever is here
 *  sorts first. */
const presencePeople = (
  members: readonly RosterEntry[],
  online: OnlinePeers,
): readonly PresencePerson[] => {
  const onlineIds = new Set(online.map((person) => person.id));
  const byId = new Map<string, PresencePerson>();
  for (const member of members) {
    byId.set(member.id, { ...member, isOnline: onlineIds.has(member.id) });
  }
  for (const person of online) {
    const member = byId.get(person.id);
    byId.set(person.id, { ...member, ...person, email: member?.email ?? "", isOnline: true });
  }
  return [...byId.values()].toSorted((a, b) => Number(b.isOnline) - Number(a.isOnline));
};

const ASSIGNABLE_ROLES = [GroupRole.Visitor, GroupRole.Member, GroupRole.Admin] as const;

const assignableRoles = (viewerRole: GroupRole, currentRole: GroupRole): GroupRole[] => {
  if (currentRole === GroupRole.Owner) return [];
  if (viewerRole === GroupRole.Owner) return [...ASSIGNABLE_ROLES];
  if (viewerRole === GroupRole.Admin && currentRole !== GroupRole.Admin) {
    return [GroupRole.Visitor, GroupRole.Member];
  }
  return [];
};

type PanelMessage = PresenceMessage | InviteMessage | SettingsMessage;

interface PresenceViewContext<Message> {
  readonly group: GroupSummary;
  readonly members: readonly RosterEntry[];
  readonly peers: OnlinePeers;
  readonly viewerRole: GroupRole;
  readonly viewerId: string;
  /** The people page sits between the invite form and its link, and the books page
   *  under the club's backups, so both of those slices are drawn here. */
  readonly invite: InviteModel;
  readonly settings: SettingsModel;
  readonly onClose: Message;
}

const roleControlView = <Message>(
  model: PresenceModel,
  person: PresencePerson,
  viewerRole: GroupRole,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const roles = assignableRoles(viewerRole, person.role);
  if (roles.length === 0) return h.span([h.Class("invite-person-role label")], [person.role]);

  const pending = model.roleChange?.memberId === person.id ? model.roleChange.role : null;

  return h.div(
    [h.Class("invite-person-role-control")],
    [
      radioMenuView(h, {
        value: person.role,
        options: roles.map((role) => ({
          value: role,
          label: role,
          title: `Change role to ${role}`,
        })),
        open: model.openRoleMenuId === person.id,
        label: `Change role for ${person.name}`,
        className: "invite-person-role-dropdown",
        triggerClassName: "invite-person-role label",
        disabled: model.savingRole,
        onToggle: ToggledRoleMenu({ memberId: person.id }),
        onSelect: (role) => ChoseRoleChange({ roleChange: { memberId: person.id, role } }),
      }),
      pending === null || pending === person.role
        ? null
        : confirmRowView(h, {
            className: "delete-confirm role-change-confirm",
            ariaLabel: "Confirm role change",
            prompt: [`Really change this user to ${pending.toUpperCase()}?`],
            cancel: {
              ariaLabel: "cancel role change",
              title: "Keep current role",
              message: ChoseRoleChange({ roleChange: null }),
            },
            confirm: {
              ariaLabel: "confirm role change",
              title: `Change role to ${pending}`,
              message: ConfirmedRoleChange(),
              disabled: model.savingRole,
            },
          }),
    ],
  );
};

const presencePeopleView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const people = presencePeople(context.members, context.peers);
  const onlineCount = people.filter((person) => person.isOnline).length;

  return h.div(
    [h.Class("invite-people")],
    [
      h.p([h.Class("invite-people-head label")], [`${onlineCount} of ${people.length} online`]),
      h.ul(
        [h.Class("invite-people-list")],
        people.map((person) =>
          h.li(
            [h.Key(person.id), h.Class(person.isOnline ? "" : "person--offline")],
            [
              h.span(
                [h.Class("invite-avatar")],
                [
                  person.avatarImageId === undefined
                    ? person.name.slice(0, 1).toUpperCase()
                    : sessionImageView(
                        { src: avatarImagePath(person.id, person.avatarImageId), alt: "" },
                        h,
                      ),
                  h.span(
                    [h.Class(`presence-pip presence-pip--${person.isOnline ? "on" : "off"}`)],
                    [],
                  ),
                ],
              ),
              h.span(
                [h.Class("invite-person-text")],
                [
                  h.span([h.Class("invite-person-name truncate")], [person.name]),
                  person.email === ""
                    ? null
                    : h.span([h.Class("invite-person-email truncate")], [person.email]),
                ],
              ),
              roleControlView(model, person, context.viewerRole, h),
            ],
          ),
        ),
      ),
    ],
  );
};

const bookMetadataView = <Message>(
  model: PresenceModel,
  tools: typeof BookTools.Type,
  canEdit: boolean,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const { sourceId } = tools;
  const downloading = model.downloadingSourceIds.includes(sourceId);
  return h.div(
    [h.Class("group-book-metadata")],
    [
      ...(canEdit
        ? [
            h.label([h.For(`book-author-${sourceId}`)], ["Author"]),
            textSubmitView(h, {
              input: [
                h.Id(`book-author-${sourceId}`),
                h.Value(tools.author),
                h.Placeholder("Author name"),
                h.OnInput((author) => ChangedBookTools({ tools: { ...tools, author } })),
              ],
              action: "Save author",
              disabled: tools.saving,
              onSubmit: SubmittedBookAuthor(),
            }),
          ]
        : []),
      buttonView(
        h,
        {
          className: "settings-action group-book-download",
          disabled: downloading,
          onClick: RequestedBookDownload({ sourceId }),
        },
        [downloading ? "downloading…" : isNative ? "Save offline" : "Download local copy"],
      ),
    ],
  );
};

const bookRowView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  sourceId: string,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const meta: SourceMeta | undefined = context.group.sourceMeta[sourceId];
  const title = context.group.bookTitles[sourceId] ?? meta?.title ?? "Untitled book";
  const wordCount = meta?.wordCount;
  const ownBook = meta?.addedBy === context.viewerId;
  const may = (own: GroupAction, any: GroupAction): boolean =>
    meta !== undefined && permits(context.viewerRole, ownBook ? own : any);
  const canDelete = may(GroupAction.DeleteOwnBook, GroupAction.DeleteAnyBook);
  const canEditMetadata = may(GroupAction.EditOwnBookMetadata, GroupAction.EditAnyBookMetadata);
  const canUseBookTools = permits(context.viewerRole, GroupAction.ReadBook);
  const tools = model.tools?.sourceId === sourceId ? model.tools : null;
  const confirming =
    model.bookDelete?.sourceId === sourceId && model.bookDelete.typedTitle === null;
  const askToDelete = (typedTitle: string | null) =>
    ChangedBookDelete({ bookDelete: { sourceId, title, typedTitle } });

  return h.li(
    [h.Key(sourceId)],
    [
      h.div(
        [h.Class("group-book-row")],
        [
          h.div(
            [h.Class("group-book-info")],
            [
              h.strong([h.Class("group-book-name")], [title]),
              meta?.author ? h.span([h.Class("group-book-author")], [meta.author]) : null,
              h.span(
                [h.Class("group-book-stats")],
                [
                  typeof wordCount === "number" ? `${wordCount.toLocaleString()} words · ` : "",
                  formatBytes(meta?.size ?? 0),
                ],
              ),
            ],
          ),
          canUseBookTools || canDelete
            ? h.div(
                [h.Class("group-book-actions")],
                [
                  canUseBookTools
                    ? h.button(
                        [
                          h.Type("button"),
                          h.Class("group-book-icon"),
                          h.OnClick(
                            ChangedBookTools({
                              tools:
                                tools === null
                                  ? { sourceId, author: meta?.author ?? "", saving: false }
                                  : null,
                            }),
                          ),
                          h.AriaExpanded(tools !== null),
                          h.AriaLabel(canEditMetadata ? "Edit book metadata" : "Book tools"),
                          h.Title("Book tools"),
                        ],
                        [toolIconView(h)],
                      )
                    : null,
                  canDelete
                    ? h.div(
                        [h.Class("group-book-delete")],
                        [
                          h.button(
                            [
                              h.Type("button"),
                              h.Class("group-book-icon"),
                              h.Disabled(model.deletingId !== null),
                              h.OnClick(askToDelete(null)),
                              h.AriaLabel(`Delete ${title}`),
                              h.AriaExpanded(confirming),
                              h.Title("Delete book"),
                            ],
                            [trashIconView(h)],
                          ),
                          confirming
                            ? confirmRowView(h, {
                                className: "delete-confirm",
                                ariaLabel: "Confirm delete",
                                prompt: ["This will delete the book for EVERYONE. Really delete?"],
                                cancel: {
                                  ariaLabel: "cancel delete",
                                  title: "Keep book",
                                  message: ChangedBookDelete({ bookDelete: null }),
                                },
                                confirm: {
                                  ariaLabel: "confirm delete",
                                  title: "Delete book",
                                  message: askToDelete(""),
                                  disabled: model.deletingId !== null,
                                },
                              })
                            : null,
                        ],
                      )
                    : null,
                ],
              )
            : null,
        ],
      ),
      tools === null ? null : bookMetadataView(model, tools, canEditMetadata, h),
    ],
  );
};

const summaryOf = (noun: string, sizes: readonly number[]): string =>
  `${counted(sizes.length, noun)} · ${formatBytes(sizes.reduce((total, size) => total + size, 0))} total`;

const booksView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  h: HtmlBuilder<Message | PanelMessage>,
): Html =>
  h.div(
    [h.Class("group-books")],
    [
      permits(context.viewerRole, GroupAction.ManageBackups)
        ? backupControlsView(context.settings, context.group, h)
        : null,
      h.p(
        [h.Class("group-books-summary label")],
        [
          summaryOf(
            "book",
            context.group.sources.map((sourceId) => context.group.sourceMeta[sourceId]?.size ?? 0),
          ),
        ],
      ),
      h.ul(
        [h.Class("group-books-list")],
        context.group.sources.map((sourceId) => bookRowView(model, context, sourceId, h)),
      ),
    ],
  );

const imagesView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  h: HtmlBuilder<Message | PanelMessage>,
): Html =>
  h.div(
    [h.Class("group-images")],
    [
      h.p(
        [h.Class("group-books-summary label")],
        [
          model.images === null
            ? model.imageError === null
              ? "Loading images…"
              : "Images unavailable"
            : summaryOf(
                "image",
                model.images.map((image) => image.size),
              ),
        ],
      ),
      model.imageError === null ? null : h.p([h.Class("group-images-error")], [model.imageError]),
      model.images === null
        ? null
        : h.ul(
            [h.Class("group-images-list")],
            model.images.map((image, index) => {
              const visible = model.visibleImages.includes(image.id);
              return h.li(
                [h.Key(image.id)],
                [
                  h.div(
                    [h.Class("group-image-row")],
                    [
                      h.span(
                        [h.Class("group-image-info")],
                        [
                          h.strong([], [`image ${index + 1}`]),
                          h.span(
                            [],
                            [`uploaded by ${image.uploaderName} · size ${formatBytes(image.size)}`],
                          ),
                        ],
                      ),
                      h.div(
                        [h.Class("group-image-actions")],
                        [
                          h.button(
                            [
                              h.Type("button"),
                              h.Class("group-image-view"),
                              h.OnClick(ToggledImagePreview({ imageId: image.id })),
                              h.AriaExpanded(visible),
                            ],
                            [`[${visible ? "hide" : "view"}]`],
                          ),
                          permits(context.viewerRole, GroupAction.DeleteAnyImage)
                            ? h.button(
                                [
                                  h.Type("button"),
                                  h.Class("group-book-icon"),
                                  h.Disabled(model.deletingId !== null),
                                  h.OnClick(RequestedImageDelete({ imageId: image.id, index })),
                                  h.AriaLabel(`Delete image ${index + 1}`),
                                  h.Title("Delete image"),
                                ],
                                [trashIconView(h)],
                              )
                            : null,
                        ],
                      ),
                    ],
                  ),
                  visible
                    ? sessionImageView(
                        {
                          src: `/groups/${model.groupRef}/images/${encodeURIComponent(image.id)}`,
                          alt: `Upload ${index + 1}`,
                          imageClass: "group-image-preview",
                        },
                        h,
                      )
                    : null,
                ],
              );
            }),
          ),
    ],
  );

const bookDeleteModalView = <Message>(
  model: PresenceModel,
  pending: typeof BookDelete.Type,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const deleting = model.deletingId === pending.sourceId;
  const matches = pending.typedTitle === pending.title;
  const cancel = ChangedBookDelete({ bookDelete: null });

  return modalView({ title: "delete book", className: "book-delete-modal", onClose: cancel }, h, [
    h.form(
      [h.Class("modal-body book-delete-confirm-body"), h.OnSubmit(SubmittedBookDelete())],
      [
        h.p(
          [],
          [
            "Deleting this book will permanently remove ",
            h.strong([], [pending.title]),
            " and all of its notes for everyone in the club.",
          ],
        ),
        h.p(
          [h.Class("book-delete-backup-warning")],
          ["We strongly recommend backing up your notes before continuing. This cannot be undone."],
        ),
        h.label(
          [h.For("book-delete-title")],
          ["Type the full book name, ", h.strong([], [pending.title]), ", to confirm."],
        ),
        h.input([
          h.Id("book-delete-title"),
          h.Value(pending.typedTitle ?? ""),
          h.Autocomplete("off"),
          h.Autofocus(true),
          h.OnInput((typedTitle) => ChangedBookDelete({ bookDelete: { ...pending, typedTitle } })),
        ]),
        h.div(
          [h.Class("book-delete-final-actions")],
          [
            h.button([h.Type("button"), h.Disabled(deleting), h.OnClick(cancel)], ["cancel"]),
            h.button(
              [h.Type("submit"), h.Disabled(!matches || deleting)],
              [deleting ? "deleting…" : "delete book and notes"],
            ),
          ],
        ),
      ],
    ),
  ]);
};

const PRESENCE_TABS = [
  { id: "people", label: "People", title: "People and invitations" },
  { id: "books", label: "Books", title: "Book club library" },
  { id: "images", label: "Images", title: "Book club images" },
] as const;

export const presenceView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const { bookDelete } = model;
  if (bookDelete !== null && bookDelete.typedTitle !== null) {
    return bookDeleteModalView(model, bookDelete, h);
  }

  const page =
    model.page === "people"
      ? inviteControlsView(context.invite, [presencePeopleView(model, context, h)], h)
      : model.page === "books"
        ? [booksView(model, context, h)]
        : [imagesView(model, context, h)];

  return modalView({ title: "group", className: "modal--invite", onClose: context.onClose }, h, [
    h.div([h.Class("modal-body group-modal-body")], page),
    modalTabsView(PRESENCE_TABS, model.page, (id) => ChangedPresencePage({ page: id }), h),
  ]);
};

export const presenceIndicatorView = <Message>(
  onlineCount: number,
  onShowPeople: Message,
  h: HtmlBuilder<Message>,
): Html =>
  h.button(
    [
      h.Type("button"),
      h.Class("presence-indicator"),
      h.OnClick(onShowPeople),
      h.AriaLabel(`${onlineCount} people online — show group`),
      h.Title("Show group"),
    ],
    [
      h.span([h.Class("presence-count")], [String(onlineCount)]),
      h.span([h.Class("presence-dot"), h.AriaHidden(true)], []),
    ],
  );
