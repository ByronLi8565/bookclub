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
import { sourceById, UNTITLED_BOOK } from "../../shared/sources.ts";
import { BookReader } from "../../shared/types/readBooks.ts";
import { avatarImagePath } from "../../shared/types/profiles.ts";
import { downloadBook } from "../logic/groups/bookDownload.ts";
import { getCachedSource, putCachedSource } from "../logic/groups/sourceCache.ts";
import { downloadFile } from "../logic/files/browserDownload.ts";
import { requestApi } from "../logic/net/bookclubClient.ts";
import { isNative } from "../logic/net/api.ts";
import { buttonView, named } from "./button.ts";
import { confirmView } from "./confirm.ts";
import { peopleIconView } from "./icons.ts";
import { type InviteMessage, type InviteModel, inviteControlsView } from "./invite.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalTabsView, modalView, tabPanelAttributes } from "./modal.ts";
import { menuView } from "./menu.ts";
import { sessionImageView } from "./sessionImage.ts";
import { type SettingsMessage, type SettingsModel, backupControlsView } from "./settings.ts";
import { type RaisedToast, errorToast } from "./toast.ts";
import type { ChangedNoteAgentPresence } from "./resources/noteAgent.ts";

type OnlinePeers = (typeof ChangedNoteAgentPresence.Type)["peers"];

const RoleChange = Schema.Struct({ memberId: Schema.String, role: GroupRoleSchema });
const BookTools = Schema.Struct({
  sourceId: Schema.String,
  /** Null until it is retyped, so saving an author leaves the title alone. */
  title: Schema.NullOr(Schema.String),
  author: Schema.String,
  saving: Schema.Boolean,
});
/** Confirmed by typing the title out. */
const Deletion = Schema.Struct({
  /** Null for the whole club. */
  sourceId: Schema.NullOr(Schema.String),
  title: Schema.String,
  typedTitle: Schema.String,
});

const PresencePage = Schema.Literals(["people", "books", "images", "hidden"]);

export const PresenceModel = Schema.Struct({
  groupRef: Schema.String,
  page: PresencePage,
  openRoleMenuId: Schema.NullOr(Schema.String),
  roleChange: Schema.NullOr(RoleChange),
  savingRole: Schema.Boolean,
  tools: Schema.NullOr(BookTools),
  deletion: Schema.NullOr(Deletion),
  deletingId: Schema.NullOr(Schema.String),
  downloadingSourceIds: Schema.Array(Schema.String),
  readers: Schema.Array(BookReader),
  /** The book whose readers are named. */
  namedReaders: Schema.NullOr(Schema.String),
  images: Schema.NullOr(Schema.Array(GroupImage)),
  imagesFailed: Schema.Boolean,
  /** The image whose delete is being asked about. */
  imageDelete: Schema.NullOr(Schema.String),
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
  deletion: null,
  deletingId: null,
  downloadingSourceIds: [],
  readers: [],
  namedReaders: null,
  images: null,
  imagesFailed: false,
  imageDelete: null,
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
const TypedBookDetail = m("TypedBookDetail", {
  field: Schema.Literals(["title", "author"]),
  value: Schema.String,
});
export const SubmittedBookDetails = m("SubmittedBookDetails");
export const SavedBookMetadata = m("SavedBookMetadata", { ...OfBook, group: GroupSummary });
const RequestedBookDownload = m("RequestedBookDownload", { sourceId: Schema.String });
export const CompletedBookDownload = m("CompletedBookDownload", OfBook);
const ChangedDeletion = m("ChangedDeletion", { deletion: Schema.NullOr(Deletion) });
const SubmittedDeletion = m("SubmittedDeletion");
export const DeletedBook = m("DeletedBook", { ...OfClub, group: GroupSummary });
export const DeletedClub = m("DeletedClub", OfClub);

const FAILURES = {
  role: ["Role change failed", "Couldn't change that member's role."],
  details: ["Save failed", "Couldn't save that book."],
  delete: ["Delete failed", "Couldn't delete that book."],
  club: ["Delete failed", "Couldn't delete the club."],
  image: ["Delete failed", "Couldn't delete that image."],
  download: ["Download failed", "Couldn't download that book."],
} as const;
export const FailedClubChange = m("FailedClubChange", {
  ...OfClub,
  change: Schema.Literals(["role", "details", "delete", "club", "image", "download"]),
  sourceId: Schema.NullOr(Schema.String),
});

export const LoadedGroupImages = m("LoadedGroupImages", {
  ...OfClub,
  images: Schema.NullOr(Schema.Array(GroupImage)),
});
export const LoadedReaders = m("LoadedReaders", { ...OfClub, readers: Schema.Array(BookReader) });
const SkippedReaders = m("SkippedReaders");
const ToggledReaderNames = m("ToggledReaderNames", { sourceId: Schema.String });
const ToggledImagePreview = m("ToggledImagePreview", { imageId: Schema.String });
const AskedImageDelete = m("AskedImageDelete", { imageId: Schema.NullOr(Schema.String) });
const ConfirmedImageDelete = m("ConfirmedImageDelete", { imageId: Schema.String });
export const DeletedGroupImage = m("DeletedGroupImage", { ...OfClub, imageId: Schema.String });

const PresenceMessage = Schema.Union([
  OpenedPresence,
  ChangedPresencePage,
  ToggledRoleMenu,
  ChoseRoleChange,
  ConfirmedRoleChange,
  ChangedMemberRole,
  ChangedBookTools,
  TypedBookDetail,
  SubmittedBookDetails,
  SavedBookMetadata,
  RequestedBookDownload,
  CompletedBookDownload,
  ChangedDeletion,
  SubmittedDeletion,
  DeletedBook,
  DeletedClub,
  FailedClubChange,
  LoadedGroupImages,
  LoadedReaders,
  SkippedReaders,
  ToggledReaderNames,
  ToggledImagePreview,
  AskedImageDelete,
  ConfirmedImageDelete,
  DeletedGroupImage,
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

const LoadReaders = Command.define("LoadReaders", {
  args: OfClub,
  messages: [LoadedReaders, SkippedReaders],
  execute: ({ groupRef }) =>
    requestApi(
      (client) => client.groups.readers({ params: { groupRef } }),
      ({ readers }) => LoadedReaders({ groupRef, readers }),
      () => SkippedReaders(),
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
  args: { ...OfClub, imageId: Schema.String },
  messages: [DeletedGroupImage, FailedClubChange],
  execute: ({ groupRef, imageId }) =>
    requestApi(
      (client) => client.groups.deleteImage({ params: { groupRef, imageId } }),
      () => DeletedGroupImage({ groupRef, imageId }),
      () => FailedClubChange({ groupRef, change: "image", sourceId: null }),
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

const DeleteClub = Command.define("DeleteClub", {
  args: OfClub,
  messages: [DeletedClub, FailedClubChange],
  execute: ({ groupRef }) =>
    requestApi(
      (client) => client.groups.delete({ params: { groupRef } }),
      () => DeletedClub({ groupRef }),
      () => FailedClubChange({ groupRef, change: "club", sourceId: null }),
    ),
});

/** In turn, so the answer kept is the one that holds both. A failure leaves the
 *  form up, and sending the same title again changes nothing. */
const SaveBookDetails = Command.define("SaveBookDetails", {
  args: { ...OfBook, title: Schema.NullOr(Schema.String), author: Schema.String },
  messages: [SavedBookMetadata, FailedClubChange],
  execute: ({ groupRef, sourceId, title, author }) =>
    requestApi(
      (client) =>
        Effect.gen(function* () {
          if (title !== null)
            yield* client.groups.renameBook({ params: { groupRef }, payload: { sourceId, title } });
          return yield* client.groups.updateBookMetadata({
            params: { groupRef, sourceId },
            payload: { author },
          });
        }),
      ({ group }) => SavedBookMetadata({ groupRef, sourceId, group }),
      () => FailedClubChange({ groupRef, change: "details", sourceId }),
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
    case "details":
      return model.tools?.sourceId === sourceId
        ? { ...model, tools: { ...model.tools, saving: false } }
        : model;
    case "delete":
    case "club":
    case "image":
      return { ...model, deletingId: null };
    case "download":
      return withoutDownload(model, sourceId);
  }
};

export const updatePresence = (model: PresenceModel, message: PresenceMessage): Fold => {
  // An answer about a club the reader has left says nothing about this one.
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
        message.page === "books"
          ? [LoadReaders({ groupRef: model.groupRef })]
          : message.page === "images" && model.images === null
            ? [LoadGroupImages({ groupRef: model.groupRef })]
            : [],
      ];
    case "LoadedReaders":
      return [{ ...model, readers: message.readers }, []];
    case "SkippedReaders":
      return [model, []];
    case "ToggledReaderNames":
      return [
        {
          ...model,
          namedReaders: model.namedReaders === message.sourceId ? null : message.sourceId,
        },
        [],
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
    case "TypedBookDetail":
      return [
        model.tools === null
          ? model
          : { ...model, tools: { ...model.tools, [message.field]: message.value } },
        [],
      ];
    case "SubmittedBookDetails": {
      const { tools, groupRef } = model;
      if (tools === null) return [model, []];
      const { sourceId, title, author } = tools;
      return [
        { ...model, tools: { ...tools, saving: true } },
        [SaveBookDetails({ groupRef, sourceId, title: title?.trim() ?? null, author })],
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
    case "ChangedDeletion":
      // A delete already in flight owns the modal until it settles.
      return [model.deletingId === null ? { ...model, deletion: message.deletion } : model, []];
    case "SubmittedDeletion": {
      const { deletion, deletingId, groupRef } = model;
      if (deletion === null || deletion.typedTitle !== deletion.title || deletingId !== null)
        return [model, []];
      const { sourceId } = deletion;
      return [
        { ...model, deletingId: sourceId ?? groupRef },
        [sourceId === null ? DeleteClub({ groupRef }) : DeleteGroupBook({ groupRef, sourceId })],
      ];
    }
    case "DeletedBook":
    case "DeletedClub":
      return [{ ...model, deletingId: null, deletion: null }, []];
    case "LoadedGroupImages":
      return [{ ...model, images: message.images, imagesFailed: message.images === null }, []];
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
    case "AskedImageDelete":
      return [{ ...model, imageDelete: message.imageId }, []];
    case "ConfirmedImageDelete": {
      const { imageId } = message;
      return [
        { ...model, deletingId: imageId },
        [DeleteGroupImage({ groupRef: model.groupRef, imageId })],
      ];
    }
    case "DeletedGroupImage":
      return [
        {
          ...model,
          deletingId: null,
          imageDelete: null,
          images: model.images?.filter((image) => image.id !== message.imageId) ?? null,
        },
        [],
      ];
  }
};

type PresencePerson = Omit<RosterEntry, "role"> & {
  readonly role: GroupRole;
  readonly isOnline: boolean;
};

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
  readonly openSourceId: string | null;
  readonly invite: InviteModel;
  readonly settings: SettingsModel;
  /** Null for someone who keeps no marks here. */
  readonly readBooks: ReadonlySet<string> | null;
  readonly hiddenBooks: ReadonlySet<string>;
  readonly hiddenNotes: Html;
  readonly onMarkBook: (sourceId: string, read: boolean) => Message;
  readonly onOpenBook: (sourceId: string) => Message;
  readonly onAddBook: Message;
  readonly onClose: Message;
}

const faceView = <Message>(person: PresencePerson, h: HtmlBuilder<Message>): Html =>
  h.span(
    [h.Key(person.id), h.Class("invite-avatar"), h.AriaHidden(true)],
    [
      person.avatarImageId === undefined
        ? person.name.slice(0, 1).toUpperCase()
        : sessionImageView({ src: avatarImagePath(person.id, person.avatarImageId), alt: "" }, h),
      person.isOnline ? h.span([h.Class("presence-pip")], []) : null,
    ],
  );

const ROLE_LABELS = {
  [GroupRole.Visitor]: "Visitor",
  [GroupRole.Member]: "Member",
  [GroupRole.Admin]: "Admin",
  [GroupRole.Owner]: "Owner",
} satisfies Record<GroupRole, string>;

const roleControlView = <Message>(
  model: PresenceModel,
  person: PresencePerson,
  viewerRole: GroupRole,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const roles = assignableRoles(viewerRole, person.role);
  if (roles.length === 0)
    return h.span([h.Class("invite-person-role")], [ROLE_LABELS[person.role]]);

  const pending = model.roleChange?.memberId === person.id ? model.roleChange.role : null;

  return h.div(
    [h.Class("invite-person-role-control")],
    [
      buttonView(
        h,
        {
          className: "invite-person-role",
          ...named(`Change role for ${person.name}`),
          disabled: model.savingRole,
          onClick: ToggledRoleMenu({ memberId: person.id }),
          attributes: [h.AriaHasPopup("menu"), h.AriaExpanded(model.openRoleMenuId === person.id)],
        },
        [ROLE_LABELS[person.role], h.span([h.AriaHidden(true)], [" \u25BE"])],
      ),
      model.openRoleMenuId === person.id
        ? menuView<Message | PanelMessage>(h, `Role for ${person.name}`, [
            roles.map((role) => ({
              text: ROLE_LABELS[role],
              checked: role === person.role,
              onClick: ChoseRoleChange({ roleChange: { memberId: person.id, role } }),
            })),
          ])
        : null,
      pending === null || pending === person.role
        ? null
        : confirmView<Message | PanelMessage>(h, {
            prompt: `Make ${person.name} ${pending === GroupRole.Admin ? "an" : "a"} ${pending}?`,
            action: `Make ${pending}`,
            disabled: model.savingRole,
            onConfirm: ConfirmedRoleChange(),
            onCancel: ChoseRoleChange({ roleChange: null }),
          }),
    ],
  );
};

const presencePeopleView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  h: HtmlBuilder<Message | PanelMessage>,
): Html =>
  h.ul(
    [h.Class("club-rows")],
    presencePeople(context.members, context.peers).map((person) =>
      h.li(
        [h.Key(person.id), h.Class("person-row")],
        [
          faceView(person, h),
          h.div(
            [h.Class("invite-person-text")],
            [
              h.span(
                [h.Class("club-row-name truncate")],
                [person.id === context.viewerId ? `${person.name} (you)` : person.name],
              ),
              person.email === ""
                ? null
                : h.span([h.Class("club-row-detail truncate")], [person.email]),
            ],
          ),
          person.isOnline ? h.span([h.Class("visually-hidden")], ["Online"]) : null,
          roleControlView(model, person, context.viewerRole, h),
        ],
      ),
    ),
  );

const deletionView = <Message>(
  { deletion, deletingId }: PresenceModel,
  ask: { readonly sourceId: string | null; readonly prompt: string; readonly field: string },
  h: HtmlBuilder<Message | PanelMessage>,
): Html | null => {
  if (deletion === null || deletion.sourceId !== ask.sourceId) return null;
  const { title, typedTitle } = deletion;
  return confirmView<Message | PanelMessage>(
    h,
    {
      prompt: ask.prompt,
      action: ask.sourceId === null ? "Delete club" : "Delete book",
      disabled: typedTitle !== title || deletingId !== null,
      above: ask.sourceId === null,
      onConfirm: SubmittedDeletion(),
      onCancel: ChangedDeletion({ deletion: null }),
    },
    [
      h.input([
        h.AriaLabel(ask.field),
        h.Placeholder(title),
        h.Value(typedTitle),
        h.Autocomplete("off"),
        h.OnInput((typed) => ChangedDeletion({ deletion: { ...deletion, typedTitle: typed } })),
      ]),
    ],
  );
};

const bookFormView = <Message>(
  tools: typeof BookTools.Type,
  title: string,
  can: { readonly rename: boolean; readonly remove: boolean },
  download: Html,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const { sourceId } = tools;
  const typedTitle = tools.title ?? title;
  const field = (name: "title" | "author", label: string, value: string): Html =>
    h.label(
      [],
      [
        label,
        h.input([
          h.Value(value),
          h.OnInput((typed) => TypedBookDetail({ field: name, value: typed })),
        ]),
      ],
    );
  return h.form(
    [h.Class("book-form"), h.OnSubmit(SubmittedBookDetails())],
    [
      can.rename ? field("title", "Title", typedTitle) : null,
      field("author", "Author", tools.author),
      h.div(
        [h.Class("book-form-actions")],
        [
          h.button(
            [h.Type("submit"), h.Disabled(tools.saving || typedTitle.trim() === "")],
            ["Save"],
          ),
          download,
          can.remove
            ? buttonView(
                h,
                {
                  className: "text-button text-button--danger",
                  onClick: ChangedDeletion({ deletion: { sourceId, title, typedTitle: "" } }),
                },
                ["Delete book"],
              )
            : null,
        ],
      ),
    ],
  );
};

/** Who has finished a book, as the club sees it: the viewer's own mark counts at once. */
const readersView = <Message>(
  model: PresenceModel,
  { members, viewerId, readBooks, settings }: PresenceViewContext<Message>,
  sourceId: string,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const sharers = new Set(
    model.readers.filter(({ sourceIds }) => sourceIds.includes(sourceId)).map(({ id }) => id),
  );
  sharers.delete(viewerId);
  if (readBooks?.has(sourceId) && settings.prefs.reader.shareReadBooks !== false)
    sharers.add(viewerId);
  const readers = members.filter(({ id }) => sharers.has(id));
  if (readers.length === 0) return null;
  const names = readers
    .map(({ id, name }) => (id === viewerId ? `${name} (you)` : name))
    .join(", ");
  const named = model.namedReaders === sourceId;
  return buttonView(
    h,
    {
      className: "book-readers plain-button",
      ariaLabel: `Read by ${names}`,
      onClick: ToggledReaderNames({ sourceId }),
      attributes: [h.AriaExpanded(named)],
    },
    [
      ...readers.map((reader) => faceView({ ...reader, isOnline: false }, h)),
      named ? h.span([h.Class("club-row-detail")], [names]) : null,
    ],
  );
};

const bookRowView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  sourceId: string,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const { group, members, viewerId, viewerRole, openSourceId } = context;
  const meta: SourceMeta | undefined = group.sourceMeta[sourceId];
  const title = sourceById(group, sourceId)?.title ?? UNTITLED_BOOK;
  const may = (own: GroupAction, any: GroupAction): boolean =>
    meta !== undefined && permits(viewerRole, meta.addedBy === viewerId ? own : any);
  const tools = model.tools?.sourceId === sourceId ? model.tools : null;
  const isOpen = sourceId === openSourceId;
  const isRead = context.readBooks?.has(sourceId) ?? false;
  const addedBy = members.find(({ id }) => id === meta?.addedBy)?.name;
  const words = meta?.wordCount;
  const downloading = model.downloadingSourceIds.includes(sourceId);
  const download = buttonView(
    h,
    {
      className: "text-button",
      disabled: downloading,
      onClick: RequestedBookDownload({ sourceId }),
    },
    [downloading ? "Downloading…" : isNative ? "Save offline" : "Download"],
  );

  return h.li(
    [h.Key(sourceId)],
    [
      h.div(
        [h.Class("book-row")],
        [
          buttonView(
            h,
            {
              className: "book-open plain-button",
              ariaLabel: `Open ${title}`,
              onClick: context.onOpenBook(sourceId),
              attributes: isOpen ? [h.AriaCurrent("true")] : [],
            },
            [
              h.span(
                [h.Class("book-cover"), h.AriaHidden(true)],
                [title.slice(0, 1).toUpperCase()],
              ),
              h.span(
                [h.Class("group-book-info")],
                [
                  h.span([h.Class("club-row-name truncate")], [title]),
                  meta?.author
                    ? h.span([h.Class("club-row-detail truncate")], [meta.author])
                    : null,
                  h.span(
                    [h.Class("club-row-detail truncate")],
                    [
                      [
                        formatBytes(meta?.size ?? 0),
                        ...(words ? [`${words.toLocaleString()} words`] : []),
                        ...(addedBy === undefined ? [] : [`added by ${addedBy}`]),
                      ].join(" · "),
                    ],
                  ),
                ],
              ),
              isOpen ? "" : h.span([h.Class("book-open-label"), h.AriaHidden(true)], ["Open"]),
            ],
          ),
          context.readBooks === null
            ? null
            : buttonView(
                h,
                {
                  className: "text-button",
                  ariaLabel: `Mark ${title} as ${isRead ? "unread" : "read"}`,
                  onClick: context.onMarkBook(sourceId, !isRead),
                },
                [isRead ? "Mark unread" : "Mark read"],
              ),
          may(GroupAction.EditOwnBookMetadata, GroupAction.EditAnyBookMetadata)
            ? buttonView(
                h,
                {
                  className: "text-button",
                  ariaLabel: `Edit ${title}`,
                  onClick: ChangedBookTools({
                    tools:
                      tools === null
                        ? { sourceId, title: null, author: meta?.author ?? "", saving: false }
                        : null,
                  }),
                  attributes: [h.AriaExpanded(tools !== null)],
                },
                ["Edit"],
              )
            : download,
        ],
      ),
      readersView(model, context, sourceId, h),
      tools === null
        ? null
        : bookFormView(
            tools,
            title,
            {
              rename: permits(viewerRole, GroupAction.RenameBook),
              remove: may(GroupAction.DeleteOwnBook, GroupAction.DeleteAnyBook),
            },
            download,
            h,
          ),
      deletionView(
        model,
        {
          sourceId,
          prompt: "Type the title to delete this book and all its notes.",
          field: "Title",
        },
        h,
      ),
    ],
  );
};

const imagesView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  h: HtmlBuilder<Message | PanelMessage>,
): readonly (Html | null)[] => [
  model.images === null
    ? model.imagesFailed
      ? h.p([h.Class("club-empty"), h.Role("status")], ["Couldn't load images."])
      : loadingView(h, "loading--settings-detail")
    : model.images.length === 0
      ? h.p([h.Class("club-empty")], ["No images yet"])
      : h.ul(
          [h.Class("club-rows")],
          model.images.map((image, index) => {
            const visible = model.visibleImages.includes(image.id);
            return h.li(
              [h.Key(image.id)],
              [
                h.div(
                  [h.Class("group-image-row")],
                  [
                    h.div(
                      [h.Class("group-image-info")],
                      [
                        h.span([h.Class("club-row-name")], [`Image ${index + 1}`]),
                        h.span(
                          [h.Class("club-row-detail truncate")],
                          [`${formatBytes(image.size)} · added by ${image.uploaderName}`],
                        ),
                      ],
                    ),
                    buttonView(
                      h,
                      {
                        className: "text-button",
                        onClick: ToggledImagePreview({ imageId: image.id }),
                        attributes: [h.AriaExpanded(visible)],
                      },
                      [visible ? "Hide" : "View"],
                    ),
                    permits(context.viewerRole, GroupAction.DeleteAnyImage)
                      ? buttonView(
                          h,
                          {
                            className: "text-button text-button--danger",
                            ariaLabel: `Delete image ${index + 1}`,
                            disabled: model.deletingId !== null,
                            onClick: AskedImageDelete({ imageId: image.id }),
                          },
                          ["Delete"],
                        )
                      : null,
                    model.imageDelete === image.id
                      ? confirmView<Message | PanelMessage>(h, {
                          prompt: "Delete this image from every note?",
                          action: "Delete image",
                          disabled: model.deletingId !== null,
                          onConfirm: ConfirmedImageDelete({ imageId: image.id }),
                          onCancel: AskedImageDelete({ imageId: null }),
                        })
                      : null,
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
];

const PRESENCE_TABS = [
  { id: "people", label: "People" },
  { id: "books", label: "Books" },
  { id: "images", label: "Images" },
  { id: "hidden", label: "Hidden notes" },
] as const;

export const presenceView = <Message>(
  model: PresenceModel,
  context: PresenceViewContext<Message>,
  h: HtmlBuilder<Message | PanelMessage>,
): Html => {
  const { page } = model;
  const { group, invite, viewerRole } = context;

  const body = (): readonly (Html | null)[] => {
    if (page === "people") return [presencePeopleView(model, context, h)];
    if (page === "images") return imagesView(model, context, h);
    if (page === "hidden") return [context.hiddenNotes];
    return [
      h.ul(
        [h.Class("club-rows")],
        group.sources
          .filter((sourceId) => !context.hiddenBooks.has(sourceId))
          .map((sourceId) => bookRowView(model, context, sourceId, h)),
      ),
    ];
  };

  const foot = (): readonly (Html | null)[] => {
    if (page === "people")
      // The link belongs to the club it was asked for.
      return permits(viewerRole, GroupAction.InviteMember) && invite.to.groupRef === model.groupRef
        ? inviteControlsView(invite, h)
        : [];
    if (page !== "books" || !permits(viewerRole, GroupAction.UploadBook)) return [];
    return [
      buttonView(h, { className: "primary-button", onClick: context.onAddBook }, ["Add a book"]),
      permits(viewerRole, GroupAction.ManageBackups)
        ? backupControlsView(context.settings, group, h)
        : null,
      permits(viewerRole, GroupAction.DeleteClub)
        ? h.div(
            [h.Class("club-delete")],
            [
              buttonView(
                h,
                {
                  className: "text-button text-button--danger",
                  onClick: ChangedDeletion({
                    deletion: { sourceId: null, title: group.displayName, typedTitle: "" },
                  }),
                },
                ["Delete club"],
              ),
              deletionView(
                model,
                {
                  sourceId: null,
                  prompt: "Type the club's name to delete it with all its books and notes.",
                  field: "Club name",
                },
                h,
              ),
            ],
          )
        : null,
    ];
  };
  const actions = foot();

  return modalView(
    {
      title: group.displayName,
      className: "modal--panel",
      tabs: modalTabsView(PRESENCE_TABS, page, (id) => ChangedPresencePage({ page: id }), h),
      onClose: context.onClose,
    },
    h,
    [
      h.div([h.Class("modal-body"), ...tabPanelAttributes(page, h)], body()),
      actions.length === 0
        ? null
        : h.div([h.Key(`${page}-foot`), h.Class(`modal-foot modal-foot--${page}`)], actions),
    ],
  );
};

const SHOWN_FACES = 3;

/** Who is reading now. With nobody online, as when offline, it still opens the club. */
export const presenceIndicatorView = <Message>(
  members: readonly RosterEntry[],
  peers: OnlinePeers,
  onShowClub: Message,
  h: HtmlBuilder<Message>,
): Html => {
  const online = presencePeople(members, peers).filter((person) => person.isOnline);
  const hidden = online.length - SHOWN_FACES;
  return buttonView(
    h,
    {
      className: "presence-indicator",
      ariaLabel:
        online.length === 0
          ? "Club"
          : `Club, ${online.length} online: ${online.map(({ name }) => name).join(", ")}`,
      title: "Club",
      onClick: onShowClub,
    },
    [
      ...(online.length === 0
        ? [peopleIconView(h)]
        : online.slice(0, SHOWN_FACES).map((person) => faceView(person, h))),
      hidden > 0 ? h.span([h.Class("presence-more"), h.AriaHidden(true)], [`+${hidden}`]) : "",
    ],
  );
};
