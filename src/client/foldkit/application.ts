import { Effect, Option, Schema, Stream } from "effect";
import { Command, Navigation, Runtime, Subscription, Update, Url } from "foldkit";
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html";
import type { Highlight as NoteHighlight } from "../../shared/types/notes.ts";
import { m } from "foldkit/message";
import { ts } from "foldkit/schema";
import { GroupSummary, Membership, RosterEntry } from "../../shared/types/groups.ts";
import { PublicUser } from "../../shared/http/compatibility.ts";
import { groupUrlName, publicIdFromGroupUrl } from "../../shared/groupUrls.ts";
import {
  makeNoteAgentResources,
  makeNoteAgentSubscriptions,
  type NoteAgentRequirements,
  type NoteAgentService,
} from "./resources/noteAgent.ts";
import { AppRoute, Club, Home, hrefFor, routeOf } from "./routes.ts";
import { clubNameErrorMessage } from "../logic/groups/groupMessages.ts";
import { effectiveHighlight } from "../logic/notes/conversation.ts";
import { SESSION_EXPIRED_EVENT } from "../logic/net/api.ts";
import { apiErrorCode, apiFailure } from "../logic/net/failure.ts";
import { requestApi } from "../logic/net/bookclubClient.ts";
import {
  cachedGroupView,
  cachedGroups,
  cachedSessionUser,
  rememberGroupView,
  rememberGroups,
  type CachedGroupView,
} from "./offlineCache.ts";
import { readLocalText, removeLocal, writeLocalText } from "../logic/storage.ts";
import {
  type AccountMessage,
  AccountModel,
  accountView,
  initialAccountModel,
  isAccountMessage,
  loadAccount,
  updateAccount,
} from "./account.ts";
import { buttonView } from "./button.ts";
import { inlineEditView } from "./inlineEdit.ts";
import { loadingView } from "./loading.ts";
import {
  CloseLoginAfterSuccess,
  type DismissedLogin,
  ForgetSession,
  LoadSession,
  type LoadedSession,
  type LoginMessage,
  LoginModel,
  type NoSession,
  SignOut,
  type SignedOut,
  initialLoginModel,
  isLoginMessage,
  loginView,
  updateLogin,
} from "./login.ts";
import { escapeKeyStream, pressOutsideModalStream } from "./modal.ts";
import { settingsIconView } from "./icons.ts";
import { avatarImagePath } from "../../shared/types/profiles.ts";
import { books, sourceById } from "../../shared/sources.ts";
import { GroupAction, permits } from "../../shared/groupPermissions.ts";
import { stepExpandedPane } from "../logic/visibility.ts";
import { InfoPage, type SelectedInfoPage, infoView } from "./info.ts";
import {
  ChangedPrefs,
  LoadUserPrefs,
  OpenedSettings,
  SettingsModel,
  initialSettingsModel,
  isSettingsMessage,
  settingsUserCommands,
  settingsView,
  updateSettings,
  type SettingsMessage,
} from "./settings.ts";
import {
  UploadModel,
  initialUploadModel,
  isUploadMessage,
  makeUploadSubscriptions,
  updateUpload,
  uploadView,
  type UploadMessage,
} from "./upload.ts";
import {
  InviteModel,
  OpenedInvite,
  initialInviteModel,
  inviteView,
  isInviteMessage,
  updateInvite,
  type InviteMessage,
} from "./invite.ts";
import {
  OpenedPresence,
  PresenceModel,
  initialPresenceModel,
  isPresenceMessage,
  presenceIndicatorView,
  presenceView,
  updatePresence,
  type PresenceMessage,
} from "./presence.ts";
import {
  AttachedNoteHighlight,
  FocusedNoteHighlight,
  NotesModel,
  SubmittedNoteOperation,
  highlightNoteOp,
  initialNotesModel,
  openNotesFor,
  isNotesMessage,
  notesHighlights,
  notesView,
  notesUserCommands,
  selectionHighlight,
  updateNotes,
  type NotesMessage,
} from "./notes.ts";
import {
  CancelledBookRename,
  ChangedReaderLayout,
  CommittedReaderSelection,
  CompletedReaderAction,
  IdentifiedReaderSession,
  ClearedReaderIdentity,
  JumpedToHighlight,
  ReaderWorkspace,
  ShowedReaderHighlights,
  SwitchedReaderPane,
  browserReaderEnvironment,
  isReaderMessage,
  makeReaderSlice,
  makeReaderSubscriptions,
  openReader,
  SelectedReaderSource,
  readerUserCommands,
  PendingJump,
  type ReaderMessage,
  type ReaderSelection,
} from "./reader.ts";
import { ThemeTokens, resolveThemeTokens } from "../../shared/types/theme.ts";
import { makeCommandShortcutSubscriptions } from "./commandShortcuts.ts";
import { SourceKind } from "../../shared/types/sources.ts";
import {
  InvokedUserCommand,
  rankCommands,
  rememberCommand,
  type UserCommand,
} from "./userCommands.ts";
import {
  PaletteModel,
  initialPaletteModel,
  PersistCommandHistory,
  ScrollCommandSelection,
  makePaletteSubscriptions,
  paletteView,
  type PaletteMessage,
} from "./commandPalette.ts";
import {
  RaisedToast,
  Toast,
  type ToastMessage,
  errorToast,
  toastViewportView,
  updateToasts,
} from "./toast.ts";

// One slice per application: the Mounts inside it own the live book handles.
const reader = makeReaderSlice(browserReaderEnvironment);
const { update: updateReader, view: readerView } = reader;

const FOLDKIT_RUNTIME_ID = "bookclub-foldkit";

export type SessionUser = typeof PublicUser.Type;

export const LoadingSession = ts("LoadingSession");
export const AnonymousSession = ts("AnonymousSession");
export const AuthenticatedSession = ts("AuthenticatedSession", { user: PublicUser });
const Session = Schema.Union([LoadingSession, AnonymousSession, AuthenticatedSession]);

const Overlay = Schema.Literals(["login", "info", "settings", "presence", "upload", "invite"]);

const Viewport = Schema.Literals(["wide", "narrow"]);

const MOBILE_VIEWPORT_QUERY = "(max-width: 720px)";

const currentViewport = (): typeof Viewport.Type =>
  globalThis.matchMedia?.(MOBILE_VIEWPORT_QUERY).matches ? "narrow" : "wide";

/** "notfound" is the server's authoritative answer, "offline" means it never
 *  answered and this device has no copy of the club to open instead, and
 *  "signedout" means it is waiting to be told who is asking. */
const ClubError = Schema.Literals(["notfound", "offline", "failed", "signedout"]);

const NewClub = Schema.Struct({
  name: Schema.String,
  pending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

const ExpandedPane = Schema.NullOr(Schema.Literals(["left", "right"]));

export const Model = Schema.Struct({
  route: AppRoute,
  session: Session,
  login: LoginModel,
  resumeUploadAfterLogin: Schema.Boolean,
  account: AccountModel,
  groups: Schema.Array(GroupSummary),
  groupsStatus: Schema.Literals(["idle", "loading", "ready", "failed"]),
  newClub: Schema.NullOr(NewClub),
  currentGroup: Schema.NullOr(GroupSummary),
  membership: Schema.NullOr(Membership),
  members: Schema.Array(RosterEntry),
  clubError: Schema.NullOr(ClubError),
  /** The token an invite link arrived with, held until the club reports whether
   *  this reader is already a member. */
  pendingInvite: Schema.NullOr(Schema.String),
  /** A book named by an incoming deep link. It waits beside an invite token
   *  until the club establishes membership, then overrides local history once. */
  pendingLinkedBook: Schema.NullOr(Schema.String),
  /** A jump into a book that is not open yet, held until it is. */
  pendingJump: Schema.NullOr(PendingJump),
  reader: Schema.NullOr(ReaderWorkspace),
  overlay: Schema.NullOr(Overlay),
  palette: PaletteModel,
  infoPage: InfoPage,
  settings: SettingsModel,
  presence: PresenceModel,
  upload: UploadModel,
  invite: InviteModel,
  /** The club name being typed over the old one, while it is. */
  renameDraft: Schema.NullOr(Schema.String),
  splitShare: Schema.Number,
  splitDragging: Schema.Boolean,
  expandedPane: ExpandedPane,
  viewport: Viewport,
  notes: NotesModel,
  toasts: Schema.Array(Toast),
  online: Schema.Boolean,
});
export type Model = typeof Model.Type;

export const SessionExpired = m("SessionExpired");
export const RequestedSignOut = m("RequestedSignOut");
export const OpenedOverlay = m("OpenedOverlay", { overlay: Overlay });
export const ClosedOverlay = m("ClosedOverlay");
const ChangedRenameDraft = m("ChangedRenameDraft", { draft: Schema.NullOr(Schema.String) });
const CommittedRename = m("CommittedRename");
const ChoseExpandedPane = m("ChoseExpandedPane", { pane: ExpandedPane });
const ChangedSplitDrag = m("ChangedSplitDrag", { dragging: Schema.Boolean });
const MovedSplitDivider = m("MovedSplitDivider", { share: Schema.Number });
export const ChangedOnline = m("ChangedOnline", { online: Schema.Boolean });
const ReturnedToTab = m("ReturnedToTab");
const ResizedViewport = m("ResizedViewport", { viewport: Viewport });
export const Navigated = m("Navigated", { route: AppRoute });
export const LoadedGroups = m("LoadedGroups", {
  userId: Schema.String,
  groups: Schema.Array(GroupSummary),
});
export const FailedGroups = m("FailedGroups", { userId: Schema.String });
export const StartedCreatingClub = m("StartedCreatingClub");
export const ChangedNewClubName = m("ChangedNewClubName", { name: Schema.NullOr(Schema.String) });
export const SubmittedNewClub = m("SubmittedNewClub");
export const FailedCreateGroup = m("FailedCreateGroup", { error: Schema.String });
export const CreatedGroup = m("CreatedGroup", { group: GroupSummary });
export const JoinedGroup = m("JoinedGroup", { group: GroupSummary });
export const FailedJoin = m("FailedJoin", { groupRef: Schema.String });
const RequestedUrl = m("RequestedUrl", { href: Schema.String });
const LeftForExternalUrl = m("LeftForExternalUrl", { href: Schema.String });
export const RenamedGroup = m("RenamedGroup", { group: GroupSummary });
export const LoadedGroup = m("LoadedGroup", {
  groupRef: Schema.String,
  group: GroupSummary,
  membership: Membership,
  members: Schema.Array(RosterEntry),
  /** The book this device last had open in the club. */
  lastSourceId: Schema.NullOr(Schema.String),
});
export const FailedGroup = m("FailedGroup", { groupRef: Schema.String, reason: ClubError });
export const SelectedBook = m("SelectedBook", { sourceId: Schema.String });
export const RequestedBookRename = m("RequestedBookRename", {
  sourceId: Schema.String,
  title: Schema.String,
});
export const RenamedBook = m("RenamedBook", { group: GroupSummary });
export const SavedParsedBookTitle = m("SavedParsedBookTitle", { group: GroupSummary });
const CompletedShellAction = m("CompletedShellAction");
export type Message =
  | PaletteMessage
  | LoginMessage
  | AccountMessage
  | ToastMessage
  | SettingsMessage
  | PresenceMessage
  | UploadMessage
  | InviteMessage
  | ReaderMessage
  | NotesMessage
  | typeof SelectedInfoPage.Type
  | typeof LoadedSession.Type
  | typeof NoSession.Type
  | typeof SignedOut.Type
  | typeof DismissedLogin.Type
  | typeof SessionExpired.Type
  | typeof RequestedSignOut.Type
  | typeof OpenedOverlay.Type
  | typeof ClosedOverlay.Type
  | typeof ChangedRenameDraft.Type
  | typeof CommittedRename.Type
  | typeof ChoseExpandedPane.Type
  | typeof ChangedSplitDrag.Type
  | typeof MovedSplitDivider.Type
  | typeof ChangedOnline.Type
  | typeof ReturnedToTab.Type
  | typeof ResizedViewport.Type
  | typeof Navigated.Type
  | typeof LoadedGroups.Type
  | typeof FailedGroups.Type
  | typeof StartedCreatingClub.Type
  | typeof ChangedNewClubName.Type
  | typeof SubmittedNewClub.Type
  | typeof FailedCreateGroup.Type
  | typeof CreatedGroup.Type
  | typeof JoinedGroup.Type
  | typeof FailedJoin.Type
  | typeof RequestedUrl.Type
  | typeof LeftForExternalUrl.Type
  | typeof RenamedGroup.Type
  | typeof LoadedGroup.Type
  | typeof FailedGroup.Type
  | typeof SelectedBook.Type
  | typeof RequestedBookRename.Type
  | typeof RenamedBook.Type
  | typeof SavedParsedBookTitle.Type
  | typeof CompletedShellAction.Type;

/** Neither renderer's content sits behind the app's `:root` custom properties
 *  — an EPUB's is in its own iframe, a PDF's is a baked raster canvas — so a
 *  theme change has to be told to whichever one is open directly. */
export const ApplyReaderColors = Command.define("ApplyReaderColors", {
  args: { tokens: ThemeTokens, kind: SourceKind },
  messages: [CompletedReaderAction],
  execute: ({ tokens, kind }) =>
    (kind === "epub"
      ? reader.epub.setColors({
          background: tokens.background,
          text: tokens.text,
          link: tokens.link,
        })
      : reader.pdf.setColors({ background: tokens.background, text: tokens.text })
    ).pipe(Effect.as(CompletedReaderAction())),
});

export const LoadGroups = Command.define("LoadGroups", {
  args: { userId: Schema.String },
  messages: [LoadedGroups, FailedGroups],
  execute: ({ userId }) =>
    requestApi(
      (client) => client.groups.list({}),
      ({ groups }) => {
        rememberGroups(userId, groups);
        return LoadedGroups({ userId, groups });
      },
      () => FailedGroups({ userId }),
    ),
});

const RememberGroups = Command.define("RememberGroups", {
  args: { userId: Schema.String, groups: Schema.Array(GroupSummary) },
  messages: [CompletedShellAction],
  execute: ({ userId, groups }) =>
    Effect.sync(() => {
      rememberGroups(userId, groups);
      return CompletedShellAction();
    }),
});

const wentWrong = (message: string) =>
  RaisedToast({ type: "error", title: "Something went wrong", message });

const RenameBook = Command.define("RenameBook", {
  args: { groupRef: Schema.String, sourceId: Schema.String, title: Schema.String },
  messages: [RenamedBook, RaisedToast],
  execute: ({ groupRef, sourceId, title }) =>
    requestApi(
      (client) => client.groups.renameBook({ params: { groupRef }, payload: { sourceId, title } }),
      ({ group }) => RenamedBook({ group }),
      () => wentWrong("Couldn't rename that book."),
    ),
});

/** Best effort: the parsed title already shows on this device. */
export const SaveParsedBookTitle = Command.define("SaveParsedBookTitle", {
  args: { groupRef: Schema.String, sourceId: Schema.String, title: Schema.String },
  messages: [SavedParsedBookTitle, CompletedShellAction],
  execute: ({ groupRef, sourceId, title }) =>
    requestApi(
      (client) =>
        client.groups.resolveBookTitle({ params: { groupRef }, payload: { sourceId, title } }),
      ({ group }) => SavedParsedBookTitle({ group }),
      () => CompletedShellAction(),
    ),
});

/** Which book a club opens on is a per-device choice. */
const selectedSourceKey = (groupId: string): string => `bookclub.selectedSource.${groupId}`;

export const RememberSelectedSource = Command.define("RememberSelectedSource", {
  args: { groupId: Schema.String, sourceId: Schema.NullOr(Schema.String) },
  messages: [CompletedShellAction],
  execute: ({ groupId, sourceId }) =>
    Effect.sync(() => {
      if (sourceId === null) removeLocal(selectedSourceKey(groupId));
      else writeLocalText(selectedSourceKey(groupId), sourceId);
      return CompletedShellAction();
    }),
});

const NAVIGATIONS = {
  push: Navigation.pushUrl,
  /** Without a history entry, so the back button cannot return to a spent invite. */
  replace: Navigation.replaceUrl,
  /** A full page load, for a link that leaves the app. */
  load: Navigation.load,
};
export const Navigate = Command.define("Navigate", {
  args: { href: Schema.String, by: Schema.Literals(["push", "replace", "load"]) },
  messages: [CompletedShellAction],
  execute: ({ href, by }) => NAVIGATIONS[by](href).pipe(Effect.as(CompletedShellAction())),
});
const pushUrl = (href: string) => Navigate({ href, by: "push" });
const replaceUrl = (href: string) => Navigate({ href, by: "replace" });

export const CreateGroup = Command.define("CreateGroup", {
  args: { displayName: Schema.String },
  messages: [CreatedGroup, FailedCreateGroup],
  execute: ({ displayName }) =>
    requestApi(
      (client) => client.groups.create({ payload: { displayName } }),
      ({ group }) => CreatedGroup({ group }),
      (error) => FailedCreateGroup({ error: apiErrorCode(error) }),
    ),
});

const loadedGroup = (groupRef: string, view: CachedGroupView) =>
  LoadedGroup({
    groupRef,
    ...view,
    lastSourceId: readLocalText(selectedSourceKey(view.group.groupId)),
  });

/**
 * A club, from the server when it answers and from this device's copy when it
 * does not. The cache key comes from the cached identity rather than the Model
 * because a cold start on a club URL loads the club and the session at once.
 */
export const LoadGroup = Command.define("LoadGroup", {
  args: { groupRef: Schema.String },
  messages: [LoadedGroup, FailedGroup],
  execute: ({ groupRef }) =>
    requestApi(
      (client) => client.groups.get({ params: { groupRef } }),
      ({ group, membership, members }) => {
        const user = cachedSessionUser();
        if (user !== null) rememberGroupView(user.id, groupRef, { group, membership, members });
        return loadedGroup(groupRef, { group, membership, members });
      },
      (error) => {
        const failure = apiFailure(error);
        if (failure === "notfound" || failure === "signedout")
          return FailedGroup({ groupRef, reason: failure });
        const user = cachedSessionUser();
        const view = user === null ? null : cachedGroupView(user.id, groupRef);
        return view === null
          ? FailedGroup({ groupRef, reason: failure === "unreachable" ? "offline" : "failed" })
          : loadedGroup(groupRef, view);
      },
    ),
});

const RenameGroup = Command.define("RenameGroup", {
  args: { groupRef: Schema.String, title: Schema.String },
  messages: [RenamedGroup, RaisedToast],
  execute: ({ groupRef, title }) =>
    requestApi(
      (client) => client.groups.rename({ params: { groupRef }, payload: { title } }),
      ({ group }) => RenamedGroup({ group }),
      () => wentWrong("Couldn't rename the club."),
    ),
});

export const JoinGroup = Command.define("JoinGroup", {
  args: { groupRef: Schema.String, token: Schema.String },
  messages: [JoinedGroup, FailedJoin],
  execute: ({ groupRef, token }) =>
    requestApi(
      (client) => client.groups.join({ params: { groupRef }, payload: { token } }),
      ({ group }) => JoinedGroup({ group }),
      () => FailedJoin({ groupRef }),
    ),
});

// Dragging always leaves enough of both panes to keep each usable.
const DESKTOP_READER_SHARE = 62;
const MIN_SPLIT_SHARE = 25;
const MAX_SPLIT_SHARE = 75;

const can = (model: Model, action: GroupAction): boolean =>
  permits(model.membership?.role ?? "visitor", action);

const clubHref = (group: GroupSummary, book: string | null = null): string => {
  const groupRef = groupUrlName(group);
  return hrefFor(Club(book === null ? { groupRef } : { groupRef, book }));
};

/** An invite names the book it was sent from, when there was one open. */
const bookInvite = (groupRef: string, open: ReaderWorkspace | null) =>
  open === null ? { groupRef } : { groupRef, sourceId: open.sourceId };

const viewerOf = ({ session }: Model): typeof PublicUser.Type | null =>
  session._tag === "AuthenticatedSession" ? session.user : null;

const applicationUserCommands = (model: Model): readonly UserCommand<Message>[] => {
  const signedIn = viewerOf(model) !== null;
  const commands: UserCommand<Message>[] = [
    {
      id: "app.settings",
      title: "Settings",
      category: "Application",
      keywords: ["preferences"],
      message: OpenedSettings({ category: null }),
    },
    {
      id: "app.info",
      title: "About & release log",
      category: "Application",
      message: OpenedOverlay({ overlay: "info" }),
    },
    {
      id: "app.home",
      title: "Go to home",
      category: "Navigation",
      keywords: ["home", "your clubs"],
      message: RequestedUrl({ href: hrefFor(Home()) }),
    },
    signedIn
      ? { id: "app.sign-out", title: "Sign out", category: "Account", message: RequestedSignOut() }
      : {
          id: "app.sign-in",
          title: "Sign in",
          category: "Account",
          message: OpenedOverlay({ overlay: "login" }),
        },
  ];
  if (signedIn)
    commands.push(
      {
        id: "app.create-club",
        title: "Create a club",
        category: "Clubs",
        keywords: ["new group"],
        message: StartedCreatingClub(),
      },
      ...model.groups.map((group) => ({
        id: `club.${group.groupId}`,
        title: `Switch to club: ${group.displayName}`,
        category: "Clubs",
        keywords: ["group", group.displayName],
        message: RequestedUrl({ href: clubHref(group) }),
      })),
    );
  const group = model.currentGroup;
  if (group === null || model.membership?.isMember !== true) return commands;
  commands.push(
    {
      id: "club.settings",
      title: "Group settings",
      category: "Club",
      keywords: ["club settings", "general preferences"],
      message: OpenedSettings({ category: "general" }),
    },
    {
      id: "club.profile",
      title: "Your club profile",
      category: "Club",
      keywords: ["display name", "avatar", "user settings"],
      message: OpenedSettings({ category: "user" }),
    },
    {
      id: "club.people",
      title: "People & books",
      category: "Club",
      keywords: ["members", "manage books", "roster"],
      message: OpenedPresence({ groupRef: groupUrlName(group) }),
    },
  );
  if (signedIn && can(model, GroupAction.UploadBook))
    commands.push({
      id: "club.upload",
      title: "Upload book",
      category: "Club",
      keywords: ["add book", "pdf", "epub"],
      message: OpenedOverlay({ overlay: "upload" }),
    });
  if (signedIn && can(model, GroupAction.InviteMember))
    commands.push({
      id: "club.invite",
      title: "Invite people",
      category: "Club",
      keywords: ["invite link", "share"],
      message: OpenedInvite(bookInvite(groupUrlName(group), model.reader)),
    });
  if (can(model, GroupAction.RenameClub))
    commands.push({
      id: "club.rename",
      title: "Rename club",
      category: "Club",
      message: ChangedRenameDraft({ draft: group.displayName }),
    });
  if (model.reader !== null) {
    const singlePage = model.settings.prefs.reader.pdfPageLayout === "single";
    commands.push(
      {
        id: "reader.settings",
        title: "Reader settings",
        category: "Reader",
        message: OpenedSettings({ category: "reader" }),
      },
      {
        id: "reader.layout",
        title: singlePage ? "Double page layout" : "Single page layout",
        category: "Reader",
        keywords: ["double page", "single page", "spread", "two pages", "layout"],
        binding: { key: "d", modifier: "none" },
        message: ChangedPrefs({
          patch: { reader: { pdfPageLayout: singlePage ? "auto" : "single" } },
        }),
      },
    );
    if (model.viewport === "wide")
      commands.push(
        {
          id: "workspace.step-left",
          title: "Expand notes pane",
          category: "Workspace",
          binding: { key: "ArrowLeft", modifier: "shift", whileTyping: true },
          message: ChoseExpandedPane({ pane: stepExpandedPane(model.expandedPane, "left") }),
        },
        {
          id: "workspace.step-right",
          title: "Expand reader pane",
          category: "Workspace",
          binding: { key: "ArrowRight", modifier: "shift", whileTyping: true },
          message: ChoseExpandedPane({ pane: stepExpandedPane(model.expandedPane, "right") }),
        },
        {
          id: "workspace.notes",
          title: model.expandedPane === "left" ? "Show notes" : "Hide notes",
          category: "Workspace",
          keywords: ["reader only"],
          message: ChoseExpandedPane({ pane: model.expandedPane === "left" ? null : "left" }),
        },
        {
          id: "workspace.reader",
          title: model.expandedPane === "right" ? "Show reader" : "Hide reader",
          category: "Workspace",
          keywords: ["notes only"],
          message: ChoseExpandedPane({ pane: model.expandedPane === "right" ? null : "right" }),
        },
        ...(model.expandedPane === null
          ? []
          : [
              {
                id: "workspace.split",
                title: "Show split view",
                category: "Workspace",
                message: ChoseExpandedPane({ pane: null }),
              },
            ]),
      );
    else
      commands.push(
        {
          id: "workspace.notes",
          title: "Show notes",
          category: "Workspace",
          keywords: ["hide reader"],
          message: SwitchedReaderPane({ pane: "notes" }),
        },
        {
          id: "workspace.reader",
          title: "Show reader",
          category: "Workspace",
          keywords: ["hide notes"],
          message: SwitchedReaderPane({ pane: "reader" }),
        },
      );
  }
  return commands;
};

const bookUserCommands = (model: Model): readonly UserCommand<Message>[] => {
  if (viewerOf(model) === null) return [];
  const current = model.currentGroup;
  return model.groups.flatMap((group) =>
    current?.groupId === group.groupId && model.membership?.isMember === false
      ? []
      : books(group).map((book) => ({
          id: `book.${group.groupId}.${book.id}`,
          title: `Switch to book: ${book.title ?? "Untitled book"}`,
          category: `Books · ${group.displayName}`,
          keywords: [book.title ?? "", book.kind, group.displayName],
          message:
            current?.groupId === group.groupId
              ? SelectedBook({ sourceId: book.id })
              : RequestedUrl({ href: clubHref(group, book.id) }),
        })),
  );
};

const discoverUserCommands = (model: Model): readonly UserCommand<Message>[] => [
  ...applicationUserCommands(model),
  ...bookUserCommands(model),
  ...(model.reader === null
    ? []
    : readerUserCommands(model.reader, can(model, GroupAction.CreateNote))),
  ...settingsUserCommands(model.settings),
  ...(model.reader === null || model.membership?.isMember !== true
    ? []
    : notesUserCommands(model.notes)),
];

const paletteCommands = (model: Model): readonly UserCommand<Message>[] =>
  rankCommands(discoverUserCommands(model), model.palette.query, model.palette.history);

export const initFromUrl = (url: Url.Url): Next => {
  const [routed, commands] = navigateTo(init(), routeOf(url));
  return [routed, [LoadSession(), ...commands]];
};

export const init = (): Model => ({
  route: Home(),
  session: LoadingSession(),
  login: initialLoginModel(),
  resumeUploadAfterLogin: false,
  account: initialAccountModel(),
  groups: [],
  groupsStatus: "idle",
  newClub: null,
  currentGroup: null,
  membership: null,
  members: [],
  clubError: null,
  pendingInvite: null,
  pendingLinkedBook: null,
  pendingJump: null,
  reader: null,
  overlay: null,
  palette: initialPaletteModel(),
  infoPage: "info",
  settings: initialSettingsModel(),
  presence: initialPresenceModel(),
  upload: initialUploadModel(),
  invite: initialInviteModel({ groupRef: "" }),
  renameDraft: null,
  splitShare: DESKTOP_READER_SHARE,
  splitDragging: false,
  expandedPane: null,
  notes: initialNotesModel(),
  viewport: currentViewport(),
  toasts: [],
  online: globalThis.navigator?.onLine ?? true,
});

type Next = Update.Return<Model, Message, NoteAgentService>;
type Step = Update.Step<Model, Message, NoteAgentService>;

const combine = (model: Model, steps: readonly Step[]): Next => Update.combine(model, steps);

const run =
  (...commands: Next[1]): Step =>
  (model) => [model, commands];

/** Answers that name a reader are only believed while that reader is signed in;
 *  anything else arrived after a sign-out or an account switch. */
const isCurrentUser = (model: Model, userId: string): boolean => viewerOf(model)?.id === userId;

const sameHighlights = (a: readonly { id: string }[], b: readonly { id: string }[]): boolean =>
  a.length === b.length && a.every((left, index) => left.id === b[index]?.id);

/** Passes a Message to the open book, if there is one. */
const tellReader = (model: Model, message: ReaderMessage): Next => {
  if (model.reader === null) return [model, []];
  const [told, commands] = updateReader(model.reader, message);
  return [{ ...model, reader: told }, commands];
};

/** Notes own the highlights; the reader paints them. */
const updateNotesSlice = (model: Model, message: NotesMessage): Next => {
  const [notes, commands] = updateNotes(model.notes, message);
  return combine({ ...model, notes }, [
    run(...commands),
    run(
      ...(message._tag === "RejectedNoteOperations"
        ? [
            errorToast(
              "Some changes couldn't sync",
              "A note you changed was edited or removed by someone else. Notes marked unsynced are only on this device.",
            ),
          ]
        : []),
    ),
    (current) => {
      if (current.reader === null) return [current, []];
      const highlights = notesHighlights(notes, current.reader.sourceId);
      return sameHighlights(current.reader.highlights, highlights)
        ? [current, []]
        : tellReader(current, ShowedReaderHighlights({ highlights }));
    },
  ]);
};

/**
 * Whether a reply about the club with `publicId` still describes the club the
 * route shows. A reply can outlive the navigation that made it stale, and
 * adopting it then would point `currentGroup` — and with it the note socket — at
 * a club the reader already left.
 */
const routeShowsClub = (model: Model, publicId: string | null): boolean =>
  publicId !== null &&
  model.route._tag === "Club" &&
  publicIdFromGroupUrl(model.route.groupRef) === publicId;

/** Everything the shell holds about the open club, held about none. */
const outsideClubs = { currentGroup: null, membership: null, members: [], reader: null } as const;

/**
 * Arriving at a route, however the reader got there: a link click, a redirect
 * after creating a club, or the first paint of a URL typed into the bar.
 * Leaving a club puts its book away. A jump held for a book belongs to the page
 * it was made on, so no route carries one forward.
 */
const navigateTo = (model: Model, route: AppRoute): Next => {
  const arrived = {
    ...model,
    route,
    pendingInvite: null,
    pendingLinkedBook: null,
    pendingJump: null,
    clubError: null,
  };
  if (route._tag === "Home") return [{ ...arrived, ...outsideClubs }, []];
  const { groupRef, invite = null, book = null } = route;
  const alreadyShowing =
    model.currentGroup !== null && groupUrlName(model.currentGroup) === groupRef;
  return [
    {
      ...arrived,
      // The token is held rather than acted on: only the club's own answer says
      // whether this reader still needs it.
      pendingInvite: invite,
      pendingLinkedBook: book,
      ...(alreadyShowing ? undefined : outsideClubs),
    },
    [LoadGroup({ groupRef })],
  ];
};

/** A committed selection is a reader fact that becomes a note: a highlight is
 *  posted on the spot, while a note carries the passage into the composer. */
const commitSelection = (
  model: Model,
  selection: ReaderSelection,
  sourceId: string,
  intent: "note" | "highlight",
): Next => {
  const highlight = selectionHighlight(sourceId, selection);
  return updateNotesSlice(
    model,
    intent === "highlight"
      ? SubmittedNoteOperation({ op: highlightNoteOp(sourceId, highlight) })
      : AttachedNoteHighlight({ highlight }),
  );
};

/** A book uploaded without a title gets the one its file carries, saved for the
 *  whole club the first time someone allowed to name it opens the book. */
const saveParsedTitle =
  (before: ReaderWorkspace): Step =>
  (model) => {
    const { reader: opened, currentGroup: group } = model;
    if (before.title !== null || opened === null || opened.title === null || group === null)
      return [model, []];
    const { title, sourceId } = opened;
    const book = sourceById(group, sourceId);
    return book === null || (book.title ?? "") !== "" || !can(model, GroupAction.RenameBook)
      ? [model, []]
      : [model, [SaveParsedBookTitle({ groupRef: groupUrlName(group), sourceId, title })]];
  };

const updateReaderSlice = (model: Model, message: ReaderMessage): Next => {
  if (message._tag === "SelectedReaderSource") {
    const [opened, commands] = updateReader(openReader(message), message);
    // Another club's notes stay in the Model until this club's connection
    // replaces them, and the same file can be a book in both.
    const highlights =
      model.notes.connectionKey === model.currentGroup?.groupId
        ? notesHighlights(model.notes, message.sourceId)
        : [];
    return [{ ...model, reader: { ...opened, highlights } }, commands];
  }
  const before = model.reader;
  if (before === null) return [model, []];
  return combine(model, [
    (current) => tellReader(current, message),
    (current) => {
      // A click on a painted highlight is the reader pointing at a note.
      if (message._tag === "ClickedEpubHighlight")
        return updateNotesSlice(
          current,
          FocusedNoteHighlight({ highlightId: message.highlightId }),
        );
      return message._tag === "CommittedReaderSelection" && before.selection !== null
        ? commitSelection(current, before.selection, before.sourceId, message.intent)
        : saveParsedTitle(before)(current);
    },
  ]);
};

/**
 * Opening a book is the club's to do: it knows each book's kind, and which one
 * was open is remembered per device. A jump held for some other book is
 * dropped, or it would fire whenever that book next happened to open.
 */
const openBook = (model: Model, group: GroupSummary, sourceId: string): Next => {
  const meta = group.sourceMeta[sourceId];
  if (meta === undefined) return [model, []];
  const open = model.reader;
  // Reopening the book on screen would reset the reader to loading, but its
  // Mount is keyed by the same book, so nothing would ever report it ready.
  // The club's slug follows its name, so only its id says it is the same club.
  if (open?.sourceId === sourceId && publicIdFromGroupUrl(open.groupRef) === group.publicId) {
    return [{ ...model, reader: { ...open, bookMenuOpen: false } }, []];
  }
  const pendingJump = model.pendingJump?.sourceId === sourceId ? model.pendingJump : null;
  const selected = SelectedReaderSource({
    groupRef: groupUrlName(group),
    sourceId,
    kind: meta.kind,
  });
  return combine({ ...model, pendingJump }, [
    (current) => updateReaderSlice(current, selected),
    run(RememberSelectedSource({ groupId: group.groupId, sourceId })),
  ]);
};

/** The reader keeps a reading place only for a signed-in member of a loaded
 *  club, and both facts can land after the book is already open. */
const reconcileReaderIdentity: Step = (model) => {
  const { reader: currentReader, currentGroup, session } = model;
  if (currentReader === null) return [model, []];
  const eligible =
    currentGroup !== null &&
    session._tag === "AuthenticatedSession" &&
    model.membership?.isMember === true;
  if (
    eligible &&
    currentReader.userId === session.user.id &&
    currentReader.groupId === currentGroup.groupId
  ) {
    return [model, []];
  }
  // The membership flag can describe the account that loaded the roster.
  if (!eligible || !model.members.some((member) => member.id === session.user.id)) {
    return currentReader.userId === null ? [model, []] : tellReader(model, ClearedReaderIdentity());
  }
  return tellReader(
    model,
    IdentifiedReaderSession({
      userId: session.user.id,
      groupId: currentGroup.groupId,
      positionPolicy: model.settings.prefs.reader.readingPositionOpenPolicy,
    }),
  );
};

/** A book can open before the preferences load or stay open while they change. */
const reconcileReaderPrefs: Step = (model) => {
  const { pdfPageLayout, smartArrows } = model.settings.prefs.reader;
  const [relaid, commands] =
    model.reader === null || model.reader.layout === pdfPageLayout
      ? [model, []]
      : tellReader(model, ChangedReaderLayout({ layout: pdfPageLayout }));
  return relaid.reader === null || relaid.reader.smartArrows === smartArrows
    ? [relaid, commands]
    : [{ ...relaid, reader: { ...relaid.reader, smartArrows } }, commands];
};

/** The viewer's club name and avatar are saved from settings, but the roster
 *  they are shown from is the host's, and is not read again until the club is. */
const withViewerProfile = (model: Model, message: SettingsMessage): Model => {
  const patch =
    message._tag === "SavedClubProfile"
      ? { name: message.profile.displayName }
      : message._tag === "UploadedAvatar"
        ? { avatarImageId: message.imageId }
        : null;
  if (patch === null) return model;
  const viewerId = viewerOf(model)?.id;
  return {
    ...model,
    members: model.members.map((member) =>
      member.id === viewerId ? { ...member, ...patch } : member,
    ),
  };
};

const updateSettingsSlice = (model: Model, message: SettingsMessage): Next => {
  const [settings, commands] = updateSettings(model.settings, message);
  const { appearance } = settings.prefs;
  const next = withViewerProfile({ ...model, settings }, message);
  const viewer = viewerOf(model);
  if (message._tag === "OpenedSettings") {
    const opened = { ...next, overlay: "settings" as const };
    // Inside a club the modal has no account page.
    if (viewer === null || model.currentGroup !== null) return [opened, commands];
    const [account, loading] = loadAccount(model.account, viewer.id);
    return [{ ...opened, account }, [...commands, ...loading]];
  }
  return [
    next,
    // `updateSettings` only replaces `appearance` when it changes, so identity tells.
    appearance === model.settings.prefs.appearance || model.reader === null
      ? commands
      : [
          ...commands,
          ApplyReaderColors({ tokens: resolveThemeTokens(appearance), kind: model.reader.kind }),
        ],
  ];
};

/** A finished upload re-reads its club, which is what opens the reader on the
 *  book. The modal closes only if it still shows that book. */
const updateUploadSlice = (model: Model, message: UploadMessage): Next => {
  const [upload, commands] = updateUpload(model.upload, message);
  const withUpload = { ...model, upload };
  if (message._tag !== "UploadedBook") return [withUpload, commands];
  const group = routeShowsClub(model, publicIdFromGroupUrl(message.groupRef))
    ? model.currentGroup
    : null;
  const finishedOnScreen = model.overlay === "upload" && message.file === model.upload.file;
  return [
    finishedOnScreen ? { ...withUpload, overlay: null } : withUpload,
    group === null
      ? commands
      : [
          ...commands,
          RememberSelectedSource({ groupId: group.groupId, sourceId: message.sourceId }),
          LoadGroup({ groupRef: groupUrlName(group) }),
        ],
  ];
};

/** Presence changes the club's roster and its books, which are the host's. */
const updatePresenceSlice = (model: Model, message: PresenceMessage): Next => {
  const [presence, commands] = updatePresence(model.presence, message);
  const withPresence = { ...model, presence };
  switch (message._tag) {
    case "OpenedPresence": {
      const opened = { ...withPresence, overlay: "presence" as const };
      if (!can(model, GroupAction.InviteMember)) return [opened, commands];
      // The people page sits inside the invite form.
      const [invite, inviting] = updateInvite(
        model.invite,
        OpenedInvite(bookInvite(message.groupRef, model.reader)),
      );
      return [{ ...opened, invite }, [...commands, ...inviting]];
    }
    case "DeletedBook": {
      const { group } = message;
      if (!routeShowsClub(model, group.publicId)) return [withPresence, commands];
      const updated = { ...withPresence, currentGroup: group, overlay: null };
      if (model.reader === null || group.sources.includes(model.reader.sourceId)) {
        return [updated, commands];
      }
      // The open book is gone, so the club falls back to its first remaining one.
      const next = group.sources[0];
      return combine(updated, [
        run(...commands),
        (current) =>
          next === undefined
            ? [
                { ...current, reader: null },
                [RememberSelectedSource({ groupId: group.groupId, sourceId: null })],
              ]
            : openBook(current, group, next),
      ]);
    }
    case "SavedBookMetadata":
      return routeShowsClub(model, message.group.publicId)
        ? [{ ...withPresence, currentGroup: message.group }, commands]
        : [withPresence, commands];
    case "ChangedMemberRole":
      return routeShowsClub(model, publicIdFromGroupUrl(message.groupRef))
        ? [{ ...withPresence, members: message.members }, commands]
        : [withPresence, commands];
    default:
      return [withPresence, commands];
  }
};

const updateInviteSlice = (model: Model, message: InviteMessage): Next => {
  const [invite, commands] = updateInvite(model.invite, message);
  return [
    { ...model, invite, overlay: message._tag === "OpenedInvite" ? "invite" : model.overlay },
    commands,
  ];
};

export const update = (model: Model, message: Message): Next =>
  combine(model, [
    (current) => updateSlices(current, message),
    reconcileGroupCatalog(model),
    reconcileNotesOwner,
    reconcileReaderPrefs,
    reconcileReaderIdentity,
    reconcilePendingJump,
  ]);

/** A loaded or changed club updates the shared catalog before leaving its workspace. */
const reconcileGroupCatalog =
  (previous: Model): Step =>
  (model) => {
    const group = model.currentGroup;
    if (
      group === null ||
      group === previous.currentGroup ||
      model.session._tag !== "AuthenticatedSession" ||
      model.membership?.isMember !== true
    )
      return [model, []];
    const groups = model.groups.some((entry) => entry.groupId === group.groupId)
      ? model.groups.map((entry) => (entry.groupId === group.groupId ? group : entry))
      : [...model.groups, group];
    return [{ ...model, groups }, [RememberGroups({ userId: model.session.user.id, groups })]];
  };

/** A draft, its filters and the notes behind them belong to one reader in one
 *  club, and must not follow them into another. */
const reconcileNotesOwner: Step = (model) => {
  const viewer = viewerOf(model);
  if (viewer === null || model.currentGroup === null) return [model, []];
  const [notes, commands] = openNotesFor(model.notes, `${viewer.id}:${model.currentGroup.groupId}`);
  return notes === model.notes ? [model, []] : [{ ...model, notes }, commands];
};

/** Replays a jump that was waiting on its book. A reader still loading cannot
 *  resolve an anchor, so this waits for the book to report itself open. */
const reconcilePendingJump: Step = (model) => {
  const { pendingJump, reader: currentReader } = model;
  return pendingJump === null ||
    currentReader?.sourceId !== pendingJump.sourceId ||
    currentReader.loading
    ? [model, []]
    : tellReader({ ...model, pendingJump: null }, JumpedToHighlight(pendingJump));
};

const jumpToHighlight = ({ anchor, sourceId }: NoteHighlight): Message =>
  JumpedToHighlight({ anchor, sourceId });

const nobodySignedIn = (model: Model): Model => ({
  ...model,
  session: AnonymousSession(),
  groups: [],
  groupsStatus: "idle",
  account: initialAccountModel(),
});

const updateSlices = (model: Model, message: Message): Next => {
  switch (message._tag) {
    case "ToggledCommandPalette": {
      const { session, palette } = model;
      if (palette.open) return [{ ...model, palette: { ...palette, open: false } }, []];
      const opened = { ...model, palette: { ...palette, open: true, query: "", selected: 0 } };
      return session._tag !== "AuthenticatedSession" || model.groupsStatus === "loading"
        ? [opened, []]
        : [{ ...opened, groupsStatus: "loading" }, [LoadGroups({ userId: session.user.id })]];
    }
    case "ChangedCommandQuery":
      return [
        { ...model, palette: { ...model.palette, query: message.query, selected: 0 } },
        [ScrollCommandSelection()],
      ];
    case "MovedCommandSelection": {
      const count = paletteCommands(model).length;
      const current = Math.min(model.palette.selected, Math.max(0, count - 1));
      return [
        {
          ...model,
          palette: {
            ...model.palette,
            selected: count === 0 ? 0 : (current + message.delta + count) % count,
          },
        },
        [ScrollCommandSelection()],
      ];
    }
    case "SelectedPaletteCommand": {
      const commands = paletteCommands(model);
      const selected = commands[Math.min(model.palette.selected, commands.length - 1)];
      return selected === undefined
        ? [model, []]
        : updateSlices(model, InvokedUserCommand({ id: selected.id }));
    }
    case "InvokedUserCommand": {
      const { palette } = model;
      const command = discoverUserCommands(model).find(({ id }) => id === message.id);
      if (command === undefined) return [model, []];
      const history = rememberCommand(palette.history, command.id);
      return combine(
        {
          ...model,
          // The palette takes the overlay it covered away with it.
          overlay: palette.open ? null : model.overlay,
          palette: { ...palette, open: false, history },
        },
        [
          (current) => updateSlices(current, command.message),
          run(PersistCommandHistory({ history })),
        ],
      );
    }
    case "CompletedPaletteAction":
    case "CompletedShellAction":
      return [model, []];
    case "SelectedInfoPage":
      return [{ ...model, infoPage: message.page }, []];
    case "RaisedToast":
    case "DismissedToast": {
      const [toasts, commands] = updateToasts(model.toasts, message);
      return [{ ...model, toasts }, commands];
    }
  }
  if (
    message._tag === "JumpedToHighlight" &&
    model.reader !== null &&
    message.sourceId !== model.reader.sourceId &&
    model.currentGroup?.sourceMeta[message.sourceId] !== undefined
  ) {
    // The note is about a book that is not open. Opening one is the host's job —
    // it owns the club and so the source's kind — and the anchor is held until
    // the reader reports that book ready.
    const [switched, commands] = updateSlices(model, SelectedBook({ sourceId: message.sourceId }));
    return [
      { ...switched, pendingJump: { sourceId: message.sourceId, anchor: message.anchor } },
      commands,
    ];
  }
  if (isReaderMessage(message)) return updateReaderSlice(model, message);
  if (message._tag === "FollowedNoteReference") {
    // A reference to note 3 is a way of pointing at note 3, so following one is
    // clicking it: the same jump, and therefore the same book-opening and the
    // same held anchor when the note lives in a book that is not open.
    return combine(model, [
      (current) => updateNotesSlice(current, message),
      (current) => {
        const { notes } = current.notes;
        const target = notes.find((note) => note.seq === message.seq);
        const byId = new Map(notes.map((note) => [note.id, note] as const));
        const highlight = target === undefined ? null : effectiveHighlight(target, byId);
        // A note with no highlight of its own, and no ancestor carrying one, has no
        // place in the book to go to. Focusing it in the panel is the whole answer.
        return highlight === null
          ? [current, []]
          : updateSlices(current, jumpToHighlight(highlight));
      },
    ]);
  }
  if (isNotesMessage(message)) return updateNotesSlice(model, message);
  if (isSettingsMessage(message)) return updateSettingsSlice(model, message);
  if (isPresenceMessage(message)) return updatePresenceSlice(model, message);
  if (isUploadMessage(message)) return updateUploadSlice(model, message);
  if (isInviteMessage(message)) return updateInviteSlice(model, message);
  if (isLoginMessage(message)) {
    const [login, commands] = updateLogin(model.login, message);
    return [{ ...model, login }, commands];
  }
  if (isAccountMessage(message)) {
    const viewer = viewerOf(model);
    if (viewer === null) return [model, []];
    const [account, commands] = updateAccount(model.account, message, viewer.id);
    return [{ ...model, account }, commands];
  }
  switch (message._tag) {
    case "LoadedSession": {
      const signingIn = model.overlay === "login";
      const sameReader = isCurrentUser(model, message.user.id);
      // A club asked for while signed out was refused, and only signing in makes
      // it worth asking again.
      const wasRefused =
        model.session._tag === "AnonymousSession" || model.clubError === "signedout";
      const clubToRefresh =
        !sameReader &&
        model.route._tag === "Club" &&
        (model.currentGroup === null
          ? wasRefused
          : model.session._tag === "AuthenticatedSession" ||
            !model.members.some((member) => member.id === message.user.id))
          ? model.route.groupRef
          : null;
      const signedIn = {
        ...model,
        session: AuthenticatedSession({ user: message.user }),
        // The clubs this device already knows about paint now rather than
        // when the network answers, and remain the answer if it never does.
        groups:
          sameReader && model.groups.length > 0 ? model.groups : cachedGroups(message.user.id),
        groupsStatus: "loading" as const,
        account: sameReader ? model.account : initialAccountModel(),
        // The login modal stays up long enough to say it worked; the page
        // behind it was already where the reader wanted to be.
        login: initialLoginModel(signingIn ? "done" : "email"),
      };
      return [
        clubToRefresh === null
          ? signedIn
          : { ...signedIn, membership: null, members: [], clubError: null },
        [
          LoadGroups({ userId: message.user.id }),
          ...(clubToRefresh === null ? [] : [LoadGroup({ groupRef: clubToRefresh })]),
          LoadUserPrefs(),
          ...(signingIn ? [CloseLoginAfterSuccess()] : []),
        ],
      ];
    }
    case "SessionExpired":
      return model.session._tag === "AuthenticatedSession"
        ? [
            {
              ...nobodySignedIn(model),
              overlay: "login",
              login: initialLoginModel(),
              resumeUploadAfterLogin: model.overlay === "upload",
            },
            [
              ForgetSession(),
              errorToast(
                "Session expired",
                "Please sign in again. Your session is no longer valid.",
              ),
            ],
          ]
        : [model, []];
    case "NoSession":
      return [nobodySignedIn(model), []];
    case "OpenedOverlay":
      // A reopened modal starts over rather than showing what the last one left.
      return [
        {
          ...model,
          overlay: message.overlay,
          ...(message.overlay === "login" && {
            login: initialLoginModel(),
            resumeUploadAfterLogin: false,
          }),
          ...(message.overlay === "upload" && { upload: initialUploadModel() }),
        },
        [],
      ];
    case "ClosedOverlay":
      return [
        model.palette.open
          ? { ...model, palette: { ...model.palette, open: false } }
          : { ...model, overlay: null },
        [],
      ];
    case "ChangedRenameDraft":
      return [{ ...model, renameDraft: message.draft }, []];
    case "CommittedRename": {
      const title = model.renameDraft?.trim() ?? "";
      const group = model.currentGroup;
      return [
        { ...model, renameDraft: null },
        title === "" || group === null || title === group.displayName
          ? []
          : [RenameGroup({ groupRef: groupUrlName(group), title })],
      ];
    }
    case "ChoseExpandedPane":
      return [{ ...model, expandedPane: message.pane }, []];
    case "ChangedSplitDrag":
      return [
        {
          ...model,
          splitDragging: message.dragging,
          // Keyboard expansion remains available, but a pointer drag never
          // turns a resize into the surprising disappearance of either pane.
          expandedPane: message.dragging ? model.expandedPane : null,
        },
        [],
      ];
    case "MovedSplitDivider":
      return [
        {
          ...model,
          splitShare: Math.min(MAX_SPLIT_SHARE, Math.max(MIN_SPLIT_SHARE, message.share)),
        },
        [],
      ];
    case "ChangedOnline": {
      const online = { ...model, online: message.online };
      // Coming back is the moment everything held from cache is stale; without
      // a refetch the app stays in whatever failed state it landed in until the
      // reader thinks to reload.
      if (!message.online) return [online, []];
      return [
        online,
        model.route._tag === "Club"
          ? [LoadSession(), LoadGroup({ groupRef: model.route.groupRef })]
          : [LoadSession()],
      ];
    }
    case "ResizedViewport":
      return [{ ...model, viewport: message.viewport }, []];
    case "Navigated":
      return navigateTo(model, message.route);
    case "ReturnedToTab":
      return [model, model.session._tag === "AuthenticatedSession" ? [LoadUserPrefs()] : []];
    case "DismissedLogin": {
      const next = model.login.step === "done" && model.resumeUploadAfterLogin ? "upload" : null;
      return [
        {
          ...model,
          // The success note's timer can run out after the reader has moved on to
          // another overlay, which is not this message's to close.
          overlay: model.overlay === "login" || model.overlay === null ? next : model.overlay,
          login: initialLoginModel(),
          resumeUploadAfterLogin: false,
        },
        [],
      ];
    }
    case "LoadedGroups":
      return isCurrentUser(model, message.userId)
        ? [{ ...model, groups: message.groups, groupsStatus: "ready" }, []]
        : [model, []];
    case "FailedGroups":
      if (!isCurrentUser(model, message.userId)) return [model, []];
      return [
        { ...model, groupsStatus: "failed" },
        // A cached list on screen is the best answer available.
        model.groups.length > 0
          ? []
          : [
              errorToast(
                "Couldn't load your clubs",
                model.online
                  ? "The server had a problem. Try again later."
                  : "You appear to be offline. Try again later.",
              ),
            ],
      ];
    case "StartedCreatingClub":
      return [
        { ...model, newClub: model.newClub ?? { name: "", pending: false, error: null } },
        model.route._tag === "Home" ? [] : [pushUrl(hrefFor(Home()))],
      ];
    case "ChangedNewClubName":
      return [
        {
          ...model,
          newClub:
            message.name === null || model.newClub === null
              ? null
              : { ...model.newClub, name: message.name },
        },
        [],
      ];
    case "SubmittedNewClub":
      return model.newClub === null || model.newClub.pending
        ? [model, []]
        : [
            { ...model, newClub: { ...model.newClub, pending: true } },
            [CreateGroup({ displayName: model.newClub.name })],
          ];
    case "FailedCreateGroup": {
      const error = clubNameErrorMessage(message.error);
      return [
        { ...model, newClub: model.newClub && { ...model.newClub, pending: false, error } },
        [errorToast("Invalid club name", error)],
      ];
    }
    case "CreatedGroup":
      return [
        {
          ...model,
          groups: [
            ...model.groups.filter((group) => group.groupId !== message.group.groupId),
            message.group,
          ],
          newClub: null,
          ...outsideClubs,
          currentGroup: message.group,
        },
        [pushUrl(clubHref(message.group))],
      ];
    case "RenamedGroup": {
      // A rename keeps the reader where they are, under the club's new URL: the
      // list keeps its order and the back button does not return to the old name.
      const groups = model.groups.map((group) =>
        group.groupId === message.group.groupId ? message.group : group,
      );
      if (!routeShowsClub(model, message.group.publicId)) return [{ ...model, groups }, []];
      return [
        { ...model, groups, currentGroup: message.group },
        [replaceUrl(clubHref(message.group))],
      ];
    }
    case "JoinedGroup":
      // The token is spent; leaving it in the address bar would let the back
      // button and a copied link try to redeem it again. Dropping it is a URL
      // change, so the club reloads through the same path every arrival takes.
      if (!routeShowsClub(model, message.group.publicId)) return [model, []];
      return [
        { ...model, currentGroup: message.group },
        [replaceUrl(clubHref(message.group, model.pendingLinkedBook))],
      ];
    case "LoadedGroup": {
      if (model.route._tag !== "Club" || model.route.groupRef !== message.groupRef) {
        return [model, []];
      }
      // An invite link is only spent once the club says this reader is not
      // already in it.
      if (!message.membership.isMember && model.pendingInvite !== null) {
        return [
          { ...model, pendingInvite: null },
          [JoinGroup({ groupRef: groupUrlName(message.group), token: model.pendingInvite })],
        ];
      }
      const { group } = message;
      const linkedBook = model.pendingLinkedBook;
      return combine(
        {
          ...model,
          pendingInvite: null,
          pendingLinkedBook: null,
          clubError: null,
          currentGroup: group,
          membership: message.membership,
          members: message.members,
        },
        [
          (current) => {
            const opening = [linkedBook, message.lastSourceId, group.sources[0]].find(
              (sourceId) => sourceId && group.sources.includes(sourceId),
            );
            return !opening || current.reader?.sourceId === opening
              ? [current, []]
              : openBook(current, group, opening);
          },
          run(...(linkedBook === null ? [] : [replaceUrl(clubHref(group))])),
        ],
      );
    }
    case "FailedGroup":
      if (model.route._tag !== "Club" || model.route.groupRef !== message.groupRef) {
        return [model, []];
      }
      if (message.reason === "signedout") {
        // Refused before the reader signed in; that club has been asked for again.
        return model.session._tag === "AuthenticatedSession"
          ? [model, []]
          : [{ ...model, clubError: "signedout" }, []];
      }
      return [{ ...model, clubError: message.reason, currentGroup: null, reader: null }, []];
    case "SelectedBook":
      return model.currentGroup === null
        ? [model, []]
        : openBook(model, model.currentGroup, message.sourceId);
    case "RequestedBookRename": {
      if (model.currentGroup === null) return [model, []];
      const title =
        model.reader?.sourceId === message.sourceId && model.reader.renamingBook
          ? model.reader.bookTitleDraft.trim()
          : message.title.trim();
      const currentTitle = sourceById(model.currentGroup, message.sourceId)?.title ?? null;
      if (title === "" || title === currentTitle) {
        return tellReader(model, CancelledBookRename());
      }
      return [
        model,
        [
          RenameBook({
            groupRef: groupUrlName(model.currentGroup),
            sourceId: message.sourceId,
            title,
          }),
        ],
      ];
    }
    case "SavedParsedBookTitle":
      return routeShowsClub(model, message.group.publicId)
        ? [{ ...model, currentGroup: message.group }, []]
        : [model, []];
    case "RenamedBook": {
      if (!routeShowsClub(model, message.group.publicId)) return [model, []];
      if (model.reader === null) return [{ ...model, currentGroup: message.group }, []];
      const [renamed, renameCommands] = updateReader(model.reader, CancelledBookRename());
      return [
        {
          ...model,
          currentGroup: message.group,
          reader: {
            ...renamed,
            title: sourceById(message.group, model.reader.sourceId)?.title ?? model.reader.title,
          },
        },
        renameCommands,
      ];
    }
    case "RequestedSignOut":
      return [model, [SignOut()]];
    case "SignedOut":
      return [nobodySignedIn(model), [pushUrl(hrefFor(Home()))]];
    case "RequestedUrl":
      return [model, [pushUrl(message.href)]];
    case "LeftForExternalUrl":
      return [model, [Navigate({ href: message.href, by: "load" })]];
    case "FailedJoin": {
      const told = errorToast("Invite failed", "That invite link isn't valid.");
      // The club was held back until the invite settled, so it is asked for again.
      return [
        model,
        model.route._tag === "Club" && routeShowsClub(model, publicIdFromGroupUrl(message.groupRef))
          ? [told, LoadGroup({ groupRef: model.route.groupRef })]
          : [told],
      ];
    }
  }
};

/**
 * A note socket exists only for a signed-in member of a loaded club. Every part
 * of the identity takes part in the resource key, so a club switch or a role
 * change releases the old connection and acquires a new one.
 */
const modelToNoteAgentRequirements = (model: Model): Option.Option<NoteAgentRequirements> =>
  model.currentGroup === null ||
  model.session._tag !== "AuthenticatedSession" ||
  model.membership?.isMember !== true
    ? Option.none()
    : Option.some({
        groupId: model.currentGroup.groupId,
        author: { id: model.session.user.id, name: model.session.user.name },
        isOwner: model.currentGroup.ownerId === model.session.user.id,
      });

const noteAgentResources = makeNoteAgentResources(modelToNoteAgentRequirements);

const noteAgentSubscriptions = makeNoteAgentSubscriptions<Model>(
  (model) => model.notes.connectionKey,
);

/** Whether anything is open over the page. */
const isCovered = (model: Model): boolean => model.overlay !== null || model.palette.open;

const readerSubscriptions = makeReaderSubscriptions<Model>(
  (model) => model.reader,
  (model) => !isCovered(model),
);
const commandShortcutSubscriptions = makeCommandShortcutSubscriptions(
  discoverUserCommands,
  (model: Model) => !isCovered(model),
);
const paletteSubscriptions = makePaletteSubscriptions<Model>((model) => model.palette);

const uploadSubscriptions = makeUploadSubscriptions<Model>((model) => model.upload);

const windowEvent = (type: string, message: Message) =>
  Subscription.fromEvent<Event, Message>({
    target: () => globalThis.window,
    type,
    toMessage: () => message,
  });

const shellSubscriptions = Subscription.make<Model, Message>()((entry) => ({
  sessionExpiry: Subscription.persistent(windowEvent(SESSION_EXPIRED_EVENT, SessionExpired())),
  online: Subscription.persistent(
    Stream.merge(
      windowEvent("online", ChangedOnline({ online: true })),
      windowEvent("offline", ChangedOnline({ online: false })),
    ),
  ),
  tabReturn: Subscription.persistent(
    Subscription.fromEventFilterMap<Event, Message>({
      target: () => globalThis.document,
      type: "visibilitychange",
      toMessage: () =>
        document.visibilityState === "visible" ? Option.some(ReturnedToTab()) : Option.none(),
    }),
  ),
  /** The workspace layout follows one breakpoint: a media-query listener is the
   *  browser fact, the Model holds the answer. */
  viewport: Subscription.persistent(
    Subscription.fromEvent<MediaQueryListEvent, Message>({
      target: () => globalThis.matchMedia(MOBILE_VIEWPORT_QUERY),
      type: "change",
      toMessage: (event) => ResizedViewport({ viewport: event.matches ? "narrow" : "wide" }),
    }),
  ),
  overlayDismissal: entry(
    { open: Schema.Boolean },
    {
      modelToDependencies: (model) => ({ open: isCovered(model) }),
      dependenciesToStream: ({ open }) =>
        Stream.when(
          Stream.merge(
            escapeKeyStream<Message>(ClosedOverlay()),
            pressOutsideModalStream<Message>(ClosedOverlay()),
          ),
          Effect.sync(() => open),
        ),
    },
  ),
  splitDrag: entry(
    { dragging: Schema.Boolean },
    {
      // The divider's share follows the pointer against the layout's own box,
      // which is why the geometry is read here rather than carried in the Model.
      modelToDependencies: (model) => ({ dragging: model.splitDragging }),
      dependenciesToStream: ({ dragging }) =>
        Stream.when(
          Stream.merge(
            Subscription.fromEventFilterMap<PointerEvent, Message>({
              target: globalThis.window,
              type: "pointermove",
              toMessage: (event) => {
                const box = globalThis.document
                  ?.querySelector(".workspace-layout")
                  ?.getBoundingClientRect();
                if (box === undefined || box.width === 0) return Option.none();
                const share = ((event.clientX - box.left) / box.width) * 100;
                return Option.some(MovedSplitDivider({ share }));
              },
            }),
            windowEvent("pointerup", ChangedSplitDrag({ dragging: false })),
          ),
          Effect.sync(() => dragging),
        ),
    },
  ),
}));

// Keep this merge local instead of calling Foldkit's aggregate helper: the PWA
// still supports iOS Safari versions without Object.hasOwn, which that helper
// uses while the application module is being evaluated.
const subscriptions = {
  ...shellSubscriptions,
  ...paletteSubscriptions,
  ...noteAgentSubscriptions,
  ...readerSubscriptions,
  ...commandShortcutSubscriptions,
  ...uploadSubscriptions,
};

const paneClass = (base: string, hidden: boolean): string =>
  hidden ? `${base} split-pane--hidden` : base;

const notesPanelLazy = createLazy();

const notesPanelView = (
  notes: Model["notes"],
  sourceId: string,
  groupRef: string,
  viewerId: string,
  group: GroupSummary | null,
  canWrite: boolean,
  prefs: Model["settings"]["prefs"]["notes"],
  members: Model["members"],
  h: HtmlBuilder<Message>,
): Html => {
  const membersById = new Map(members.map((member) => [member.id, member]));
  return notesView(
    notes,
    {
      sourceId,
      groupRef,
      jumpToHighlight,
      viewer: { userId: viewerId, isOwner: group?.ownerId === viewerId },
      canWrite,
      showTags: prefs.showHashtags,
      extractTags: prefs.hashtagsAddTags,
      // Avatars are a preference; without the resolver the panel falls through
      // to its avatar-less markup, which is what turning them off means.
      avatarFor: prefs.showAvatars
        ? (author) => {
            const member = membersById.get(author.id);
            return {
              url:
                member?.avatarImageId === undefined
                  ? null
                  : avatarImagePath(author.id, member.avatarImageId),
              initials: author.name.slice(0, 1).toUpperCase(),
              name: author.name,
            };
          }
        : undefined,
      bookTitles: new Map(
        (group ? books(group) : []).map(({ id, title }) => [id, title ?? "Untitled book"]),
      ),
    },
    h,
  );
};

const workspaceLayoutView = (
  model: Model,
  activeReader: ReaderWorkspace,
  groupRef: string,
  h: HtmlBuilder<Message>,
): Html => {
  const narrow = model.viewport === "narrow";
  const viewerId = viewerOf(model)?.id ?? "";
  // Most frames carry a reader or chrome message the notes never see. Every
  // argument is the Model's own reference or a primitive, so the panel is
  // rebuilt only when something it shows changed.
  const notes = notesPanelLazy(notesPanelView, [
    model.notes,
    activeReader.sourceId,
    groupRef,
    viewerId,
    model.currentGroup,
    model.membership?.isMember === true,
    model.settings.prefs.notes,
    model.members,
    h,
  ]);
  // An expanded pane is a share of 100 or 0; mid-drag the panes both stay
  // rendered so the one being uncovered is already there when the press ends.
  const share =
    model.expandedPane === "left" ? 100 : model.expandedPane === "right" ? 0 : model.splitShare;
  const hideReader = !model.splitDragging && model.expandedPane === "right";
  const hideNotes = !model.splitDragging && model.expandedPane === "left";
  const track = h.div(
    [
      h.Class(narrow ? "workspace-layout-track pager-track" : "workspace-layout-track"),
      ...(narrow && activeReader.pane === "notes"
        ? [h.Style({ transform: "translateX(-100%)" })]
        : []),
    ],
    [
      h.div(
        [
          h.Key("reader"),
          h.Class(
            narrow
              ? "pager-page"
              : paneClass(
                  `split-pane split-pane--reader${
                    activeReader.spreadPaneExpanded ? " split-pane--reader-spread" : ""
                  }`,
                  hideReader,
                ),
          ),
          ...(narrow ? [] : [h.Style({ width: `${share}%` }), h.AriaHidden(hideReader)]),
        ],
        [
          readerView(
            activeReader,
            {
              books: model.currentGroup === null ? [] : books(model.currentGroup),
              title: model.currentGroup?.bookTitles[activeReader.sourceId] ?? activeReader.title,
              onSelectBook: (sourceId) =>
                InvokedUserCommand({ id: `book.${model.currentGroup?.groupId}.${sourceId}` }),
              onCommand: (id) => InvokedUserCommand({ id }),
              // Renaming a book is a permission, not a decoration.
              onRenameBook: can(model, GroupAction.RenameBook)
                ? (sourceId, title) => RequestedBookRename({ sourceId, title })
                : null,
              onAddBook: can(model, GroupAction.UploadBook)
                ? InvokedUserCommand({ id: "club.upload" })
                : null,
              readerOnlyControl: narrow
                ? null
                : {
                    expanded: model.expandedPane === "left",
                    onToggle: InvokedUserCommand({ id: "workspace.notes" }),
                  },
              colors: resolveThemeTokens(model.settings.prefs.appearance),
            },
            h,
          ),
        ],
      ),
      narrow
        ? null
        : h.div(
            [
              h.Key("divider"),
              h.Class("split-divider"),
              h.OnPointerDown(() => Option.some(ChangedSplitDrag({ dragging: true }))),
            ],
            [],
          ),
      h.div(
        [
          h.Key("notes"),
          h.Class(narrow ? "pager-page" : paneClass("split-pane split-pane--notes", hideNotes)),
          ...(narrow ? [] : [h.Style({ width: `${100 - share}%` }), h.AriaHidden(hideNotes)]),
        ],
        [notes],
      ),
    ],
  );
  if (!narrow) {
    const expanded = model.expandedPane === null ? "" : ` split--expanded-${model.expandedPane}`;
    return h.div(
      [
        h.Class(
          `workspace-layout ${model.splitDragging ? "split is-dragging" : "split"}${expanded}`,
        ),
      ],
      [
        track,
        // A transparent sheet over both panes for the length of the drag, so a
        // press that starts on the divider cannot be stolen by the book.
        model.splitDragging ? h.div([h.Class("split-overlay")], []) : null,
      ],
    );
  }
  const pageTab = (pane: "reader" | "notes", label: string): Html =>
    buttonView(
      h,
      {
        title: `Show ${pane}`,
        onClick: SwitchedReaderPane({ pane }),
        attributes: [h.AriaPressed(String(activeReader.pane === pane))],
      },
      [label],
    );
  return h.div(
    [h.Class("workspace-layout pager")],
    [
      track,
      h.div(
        [h.Class("pager-tabs")],
        activeReader.selection === null
          ? [pageTab("reader", "Reader"), pageTab("notes", "Notes")]
          : [
              buttonView(
                h,
                {
                  className: "pager-add-note",
                  title: "Add a note on this selection",
                  onClick: CommittedReaderSelection({ intent: "note" }),
                },
                ["Add Note"],
              ),
              buttonView(
                h,
                {
                  className: "pager-add-note pager-highlight",
                  title: "Highlight this selection",
                  onClick: CommittedReaderSelection({ intent: "highlight" }),
                },
                ["Highlight"],
              ),
            ],
      ),
    ],
  );
};

const overlayView = (model: Model, h: HtmlBuilder<Message>): Html | null => {
  const group = model.currentGroup;
  switch (model.overlay) {
    case "login":
      return loginView(model.login, h);
    case "info":
      return infoView(model.infoPage, ClosedOverlay(), h);
    case "settings":
      return settingsView(
        model.settings,
        {
          book: group === null ? null : settingsBook(model, group),
          signedIn: viewerOf(model) !== null,
          onClose: ClosedOverlay(),
          accountSection: accountView(model.account, h),
        },
        h,
      );
    case "upload":
      return group === null
        ? null
        : uploadView(model.upload, { groupRef: groupUrlName(group), onClose: ClosedOverlay() }, h);
    case "presence":
      return group === null
        ? null
        : presenceView(
            model.presence,
            {
              group,
              members: model.members,
              peers: model.notes.peers,
              viewerRole: model.membership?.role ?? "visitor",
              viewerId: viewerOf(model)?.id ?? "",
              invite: model.invite,
              settings: model.settings,
              onClose: ClosedOverlay(),
            },
            h,
          );
    case "invite": {
      const { groupRef } = model.invite.to;
      const invited = model.groups.find((candidate) => groupUrlName(candidate) === groupRef);
      return invited === undefined
        ? null
        : inviteView(model.invite, { clubName: invited.displayName, onClose: ClosedOverlay() }, h);
    }
    case null:
      return model.session._tag === "AnonymousSession" && model.route._tag === "Club"
        ? loginView(model.login, h)
        : null;
  }
};

const commandPaletteView = (model: Model, h: HtmlBuilder<Message>): Html =>
  paletteView(
    model.palette,
    paletteCommands(model),
    ClosedOverlay(),
    model.groupsStatus === "loading"
      ? "Updating clubs and books…"
      : model.groupsStatus === "failed"
        ? "Couldn't refresh clubs and books. Showing saved commands."
        : null,
    h,
  );

/** The club's own profile for the settings modal: who the reader is inside this
 *  club, which is a roster entry rather than the account. */
const settingsBook = (model: Model, group: GroupSummary) => {
  const viewerId = viewerOf(model)?.id ?? "";
  const me = model.members.find((member) => member.id === viewerId);
  const profile =
    me?.avatarImageId === undefined
      ? { id: viewerId, displayName: me?.name ?? "You" }
      : { id: viewerId, displayName: me.name, avatarImageId: me.avatarImageId };
  return { groupId: group.groupId, slug: group.slug, publicId: group.publicId, profile };
};

const renamableTitle = (model: Model, value: string, h: HtmlBuilder<Message>): Html => {
  if (!can(model, GroupAction.RenameClub)) return h.h1([], [value]);
  return model.renameDraft === null
    ? h.h1(
        [
          h.Title("Double-click to rename the club"),
          h.OnDoubleClick(ChangedRenameDraft({ draft: value })),
        ],
        [value],
      )
    : inlineEditView<Message>(h, {
        className: "topbar-title-edit",
        label: "club name",
        value: model.renameDraft,
        onInput: (draft) => ChangedRenameDraft({ draft }),
        onCommit: CommittedRename(),
        onCancel: ChangedRenameDraft({ draft: null }),
      });
};

const backToClubs = (className: string, h: HtmlBuilder<Message>): Html =>
  h.a([h.Class(className), h.Href(hrefFor(Home())), h.AriaLabel("back to your clubs")], ["\u2039"]);

const settingsButton = (className: string, h: HtmlBuilder<Message>): Html =>
  buttonView(
    h,
    {
      className: `${className} icon-button`,
      ariaLabel: "settings",
      title: "Settings",
      onClick: InvokedUserCommand({ id: "app.settings" }),
    },
    [settingsIconView(h)],
  );

const infoButton = (className: string, h: HtmlBuilder<Message>): Html =>
  buttonView(
    h,
    {
      className,
      ariaLabel: "open info",
      title: "About & release log",
      onClick: InvokedUserCommand({ id: "app.info" }),
    },
    ["i"],
  );

export const workspaceHeaderView = (
  model: Model,
  displayName: string,
  h: HtmlBuilder<Message>,
): Html =>
  h.header(
    [h.Class("topbar")],
    [
      backToClubs("topbar-home", h),
      renamableTitle(model, displayName, h),
      presenceIndicatorView(model.notes.peers.length, InvokedUserCommand({ id: "club.people" }), h),
      settingsButton("settings-button", h),
      infoButton("workspace-info-button", h),
    ],
  );

/** The club, open on its book: the `.app` shell, its header, and the split.
 *  Chrome hiding is a class on the shell, which is what the CSS keys off. */
const workspaceView = (
  model: Model,
  activeReader: ReaderWorkspace,
  groupRef: string,
  h: HtmlBuilder<Message>,
): Html =>
  h.div(
    [h.Class(activeReader.chromeLevel >= 1 ? "app app--chrome-hidden" : "app")],
    [
      workspaceHeaderView(model, model.currentGroup?.displayName ?? "Bookclub", h),
      workspaceLayoutView(model, activeReader, groupRef, h),
    ],
  );

/** The card the whole signed-out and club-picking experience sits on.
 *  `home.css` draws its stacked border, its centre rule, and its bookmark. */
const homeCard = (h: HtmlBuilder<Message>, children: Html[]): Html =>
  h.div([h.Class("home")], [h.div([h.Class("home-card")], children)]);

/** The card's top-left corner: the way into settings and into the info screen. */
const homeTopButtons = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.div(
    [h.Class("home-top-buttons")],
    [
      viewerOf(model) === null ? null : settingsButton("home-settings-button", h),
      infoButton("home-info-button", h),
    ],
  );

/** The card's top-right corner: who you are, or the way in. */
const loginCorner = (model: Model, h: HtmlBuilder<Message>): Html => {
  const { session } = model;
  return h.div(
    [h.Class("home-corner home-corner--login")],
    [
      session._tag === "LoadingSession"
        ? loadingView(h, "loading--inline")
        : session._tag === "AuthenticatedSession"
          ? h.div(
              [h.Class("login login--authed")],
              [
                h.span([h.Class("login-email")], [session.user.email]),
                buttonView(
                  h,
                  {
                    className: "login-link plain-button",
                    title: "Sign out",
                    onClick: InvokedUserCommand({ id: "app.sign-out" }),
                  },
                  ["sign out"],
                ),
              ],
            )
          : buttonView(
              h,
              {
                className: "login-signin",
                title: "Sign in",
                onClick: InvokedUserCommand({ id: "app.sign-in" }),
              },
              ["sign in"],
            ),
    ],
  );
};

const clubList = (model: Model, h: HtmlBuilder<Message>): Html => {
  const { session, groupsStatus } = model;
  const note = (text: string): Html => h.span([h.Class("home-existing-label")], [text]);
  if (session._tag === "AnonymousSession") return note("sign in to see your clubs");
  const loading = groupsStatus === "loading";
  if (session._tag === "LoadingSession" || (loading && model.groups.length === 0))
    return loadingView(h, "loading--home-clubs");
  if (model.groups.length === 0)
    return note(
      groupsStatus === "failed"
        ? `clubs unavailable \u2014 ${model.online ? "try again later" : "reconnect to try again"}`
        : "no clubs yet \u2014 create one above",
    );
  return loading || groupsStatus === "failed"
    ? h.div(
        [h.Class("home-club-results")],
        [
          clubListItems(model, h),
          h.span(
            [h.Class("home-clubs-status"), h.Role("status")],
            [loading ? "refreshing clubs…" : "showing saved clubs"],
          ),
        ],
      )
    : clubListItems(model, h);
};

const clubListItems = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.ul(
    [h.Class("home-club-list")],
    model.groups.map((group) =>
      h.li(
        [h.Key(group.groupId)],
        [
          h.a([h.Href(clubHref(group))], [group.displayName]),
          buttonView(
            h,
            {
              className: "login-link plain-button",
              title: "Invite people",
              onClick: OpenedInvite({ groupRef: groupUrlName(group) }),
            },
            ["invite"],
          ),
        ],
      ),
    ),
  );

const createClubView = ({ newClub }: Model, h: HtmlBuilder<Message>): Html =>
  newClub
    ? h.form(
        [h.Class("home-create"), h.OnSubmit(SubmittedNewClub())],
        [
          h.input([
            h.Type("text"),
            h.AriaLabel("Club name"),
            h.Placeholder("club name"),
            h.Value(newClub.name),
            h.OnInput((name) => ChangedNewClubName({ name })),
            h.OnKeyDownPreventDefault((key) =>
              key === "Escape" ? Option.some(ChangedNewClubName({ name: null })) : Option.none(),
            ),
          ]),
          h.button(
            [
              h.Type("submit"),
              h.Class("home-create-confirm"),
              h.AriaLabel("create"),
              h.Title("Create club"),
              h.Disabled(newClub.name === "" || newClub.pending),
            ],
            ["+"],
          ),
        ],
      )
    : buttonView(
        h,
        {
          className: "home-action",
          title: "Create a new bookclub",
          onClick: InvokedUserCommand({ id: "app.create-club" }),
        },
        ["create a new bookclub"],
      );

const homeView = (model: Model, h: HtmlBuilder<Message>): Html =>
  homeCard(h, [
    homeTopButtons(model, h),
    loginCorner(model, h),
    h.div(
      [h.Class("home-main")],
      [
        h.h1([h.Class("home-title")], ["Bookclub"]),
        viewerOf(model) === null ? null : createClubView(model, h),
        model.newClub?.error ? h.p([h.Class("login-error")], [model.newClub.error]) : null,
        h.div([h.Class("home-clubs")], [clubList(model, h)]),
      ],
    ),
    h.div([h.Class("home-corner home-corner--credit")], ["a project by Byron Li"]),
  ]);

/** A club with nothing to read in it yet, on the same card the clubs list lives on. */
const clubCard = (h: HtmlBuilder<Message>, title: string, content: Html): Html =>
  homeCard(h, [
    backToClubs("home-back", h),
    h.div([h.Class("home-main")], [h.h1([h.Class("home-title")], [title]), content]),
  ]);

const clubMessageView = (h: HtmlBuilder<Message>, title: string, body: string): Html =>
  clubCard(h, title, h.p([], [body]));

/** A club with no book yet: the one place a book gets added from. */
const noBookView = (group: GroupSummary, h: HtmlBuilder<Message>): Html =>
  clubCard(
    h,
    group.displayName,
    buttonView(
      h,
      {
        className: "home-upload-link plain-button",
        title: "Upload a book or PDF",
        onClick: InvokedUserCommand({ id: "club.upload" }),
      },
      ["upload the club's book or PDF"],
    ),
  );

/** The chrome a club wears while it is still resolving, so the page does not
 *  jump when the book arrives. */
const workspaceLoadingView = (model: Model, h: HtmlBuilder<Message>): Html => {
  const narrow = model.viewport === "narrow";
  return h.div(
    [h.Class("app")],
    [
      workspaceHeaderView(model, model.currentGroup?.displayName ?? "Bookclub", h),
      h.div(
        [h.Class(narrow ? "workspace-layout pager" : "workspace-layout split")],
        [
          h.div(
            [h.Class(narrow ? "workspace-layout-track pager-track" : "workspace-layout-track")],
            [
              h.div(
                [
                  h.Class(narrow ? "pager-page" : "split-pane"),
                  ...(narrow ? [] : [h.Style({ width: `${model.splitShare}%` })]),
                ],
                [
                  h.div(
                    [h.Class("reader")],
                    [
                      h.div(
                        [h.Class("reader-bar")],
                        [h.span([h.Class("reader-title")], []), h.span([h.Class("spacer")], [])],
                      ),
                      h.div(
                        [h.Class("reader-stage")],
                        [h.div([h.Class("reader-surface")], [loadingView(h, "loading--reader")])],
                      ),
                    ],
                  ),
                ],
              ),
              narrow ? null : h.div([h.Class("split-divider"), h.AriaHidden(true)], []),
              h.div(
                [h.Class(narrow ? "pager-page" : "split-pane split-pane--grow")],
                [
                  h.aside(
                    [h.Class("note-panel")],
                    [h.h2([], ["Notes"]), loadingView(h, "loading--note-panel")],
                  ),
                ],
              ),
            ],
          ),
        ],
      ),
    ],
  );
};

/** A club, in whichever state it is in: still resolving, closed to you, empty,
 *  or open on its book. */
const clubPageView = (model: Model, groupRef: string, h: HtmlBuilder<Message>): Html => {
  if (model.session._tag === "AnonymousSession") {
    return homeCard(h, [
      loginCorner(model, h),
      h.div(
        [h.Class("home-main")],
        [h.h1([h.Class("home-title")], ["Bookclub"]), h.p([], ["Sign in to open this club."])],
      ),
    ]);
  }
  // A club that cannot be opened says so. Without these the page spins forever
  // behind a toast, which is what a reader sees as the app being broken.
  if (model.clubError === "notfound") {
    return clubMessageView(h, "No such club", `"${groupRef}" doesn't exist.`);
  }
  if (model.clubError === "offline") {
    return clubMessageView(
      h,
      "You're offline",
      "Can't reach the server, and this club isn't cached on this device yet. Reconnect and try again.",
    );
  }
  if (model.clubError === "failed") {
    return clubMessageView(
      h,
      "Couldn't open this club",
      "The server had a problem. Reload the page to try again.",
    );
  }
  const group = model.currentGroup;
  if (group === null || !routeShowsClub(model, group.publicId)) {
    return workspaceLoadingView(model, h);
  }
  if (model.membership !== null && !model.membership.isMember) {
    return clubMessageView(h, "Members only", "You need an invite to join this club.");
  }
  if (group.sources.length === 0) return noBookView(group, h);
  return model.reader === null
    ? workspaceLoadingView(model, h)
    : workspaceView(model, model.reader, groupRef, h);
};

/** Reassurance that reading and note-taking keep working with no connection. */
const offlineBannerView = (h: HtmlBuilder<Message>): Html =>
  h.div(
    [h.Class("offline-banner"), h.Role("status"), h.AriaLive("polite")],
    ["You're offline — you can keep reading and taking notes; changes sync when you reconnect."],
  );

/**
 * A banner, the route, and the toasts. The page owns its own full-screen
 * chrome — the workspace renders `.app` and the card pages render `.home` — so
 * the shell adds none of its own.
 */
export const shellView = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.div(
    [h.Class("foldkit-root")],
    [
      model.online ? null : offlineBannerView(h),
      // Loading and error pages retain the same shell so global commands stay accessible.
      model.route._tag === "Club"
        ? clubPageView(model, model.route.groupRef, h)
        : homeView(model, h),
      model.palette.open ? commandPaletteView(model, h) : overlayView(model, h),
      model.toasts.length === 0 ? null : toastViewportView(model.toasts, h),
    ],
  );

/**
 * A link to somewhere in the app pushes its URL and nothing more; the route
 * change comes back through `onUrlChange`. Keeping that one way round is what
 * makes the address bar and the Model incapable of disagreeing — every route
 * change in the app, clicked or programmatic, arrives as a URL first.
 */
export const onUrlRequest = (request: Navigation.UrlRequest): Message =>
  request._tag === "Internal"
    ? RequestedUrl({ href: Url.toString(request.url) })
    : LeftForExternalUrl({ href: request.href });

export const makeBookclubApplication = (container: HTMLElement) => {
  container.id = FOLDKIT_RUNTIME_ID;
  return Runtime.makeApplication<Model, Message, never, NoteAgentService>({
    Model,
    container,
    routing: { onUrlRequest, onUrlChange: (url) => Navigated({ route: routeOf(url) }) },
    init: initFromUrl,
    update,
    managedResources: noteAgentResources,
    subscriptions,
    view: (model, h) => ({
      title: model.currentGroup?.displayName ?? "Bookclub",
      body: shellView(model, h),
    }),
    devTools: false,
  });
};
