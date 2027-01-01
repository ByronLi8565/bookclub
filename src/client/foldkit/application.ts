import { Effect, Option, Schema, Stream } from "effect";
import { Command, Navigation, Runtime, Subscription, Update, Url } from "foldkit";
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html";
import type { Highlight as NoteHighlight } from "../../shared/types/notes.ts";
import { m } from "foldkit/message";
import { ts } from "foldkit/schema";
import {
  type GroupRole,
  GroupSummary,
  Membership,
  RosterEntry,
} from "../../shared/types/groups.ts";
import { PublicUser } from "../../shared/http/compatibility.ts";
import { groupUrlName, publicIdFromGroupUrl } from "../../shared/groupUrls.ts";
import {
  makeNoteAgentResources,
  makeNoteAgentSubscriptions,
  type NoteAgentRequirements,
  type NoteAgentService,
} from "./resources/noteAgent.ts";
import { AppRoute, Home, clubHref, hrefFor, routeOf } from "./routes.ts";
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
import {
  HomeModel,
  closedHome,
  contentsView,
  isHomeMessage,
  lastPageView,
  makeHomeSubscriptions,
  settleHome,
  spreadView,
  updateHome,
  type HomeMessage,
} from "./home.ts";
import { inlineEditView } from "./inlineEdit.ts";
import { loadingView } from "./loading.ts";
import {
  ChoseLoginStep,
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
  loginFormView,
  loginView,
  updateLogin,
} from "./login.ts";
import {
  dialogKeyStream,
  enterDialogStream,
  pressOutsideModalStream,
  returnFocusStream,
} from "./modal.ts";
import {
  filterIconView,
  infoIconView,
  moreIconView,
  notesPaneIconView,
  settingsIconView,
} from "./icons.ts";
import { menuView } from "./menu.ts";
import { type LoadedReadMarks, MarkedBook, SaveReadMark, SyncReadMarks } from "./readBooks.ts";
import { ReadMark } from "../../shared/types/readBooks.ts";
import { localReadMarks } from "../logic/settings/readBooks.ts";
import { avatarImagePath } from "../../shared/types/profiles.ts";
import { books, sourceById } from "../../shared/sources.ts";
import { GroupAction, permits } from "../../shared/groupPermissions.ts";
import { notePlaces } from "../logic/reader/places.ts";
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
  addBookView,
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
  ClosedConversation,
  FocusedNoteHighlight,
  NotesModel,
  ToggledNoteFilter,
  SubmittedNoteOperation,
  highlightNoteOp,
  initialNotesModel,
  openNotesFor,
  isNotesMessage,
  makeNotesSubscriptions,
  notesDockView,
  isNoteFilterOpen,
  hiddenNotesView,
  notesHighlights,
  notesInScope,
  notesView,
  notesUserCommands,
  selectionHighlight,
  updateNotes,
  type NotesMessage,
  type NotesViewContext,
} from "./notes.ts";
import {
  AnsweredReadPrompt,
  CancelledBookRename,
  ChangedReaderLayout,
  ClosedReaderMenus,
  CompletedReaderAction,
  IdentifiedReaderSession,
  ClearedReaderIdentity,
  JumpedToHighlight,
  ReaderWorkspace,
  ShowedReaderHighlights,
  ShowedReaderProgress,
  SwitchedReaderPane,
  isReaderMessage,
  makeReaderSlice,
  makeReaderSubscriptions,
  openReader,
  SelectedReaderSource,
  readerUserCommands,
  PendingJump,
  bookMenuView,
  pressOutsideStream,
  readerToolsView,
  toolView,
  viewControlsView,
  type ReaderMessage,
  type ReaderSelection,
  type ReaderViewContext,
} from "./reader.ts";
import { ThemeTokens, resolveThemeTokens } from "../../shared/types/theme.ts";
import { makeCommandShortcutSubscriptions } from "./commandShortcuts.ts";
import { SourceKind } from "../../shared/types/sources.ts";
import { InvokedUserCommand, rememberCommand, type UserCommand } from "./userCommands.ts";
import {
  PaletteModel,
  initialPaletteModel,
  PersistCommandHistory,
  ToggledCommandPalette,
  ScrollCommandSelection,
  makePaletteSubscriptions,
  commandSections,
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
const reader = makeReaderSlice();
const { update: updateReader, view: readerView } = reader;

const FOLDKIT_RUNTIME_ID = "bookclub-foldkit";

const LoadingSession = ts("LoadingSession");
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
  home: HomeModel,
  currentGroup: Schema.NullOr(GroupSummary),
  membership: Schema.NullOr(Membership),
  members: Schema.Array(RosterEntry),
  clubError: Schema.NullOr(ClubError),
  /** Held until the club says whether this reader is already a member. */
  pendingInvite: Schema.NullOr(Schema.String),
  /** The book an incoming link names, held until the club loads. */
  pendingLinkedBook: Schema.NullOr(Schema.String),
  /** A jump into a book that is not open yet, held until it is. */
  pendingJump: Schema.NullOr(PendingJump),
  reader: Schema.NullOr(ReaderWorkspace),
  /** The signed-in reader's, in every club. */
  readMarks: Schema.Array(ReadMark),
  overlay: Schema.NullOr(Overlay),
  palette: PaletteModel,
  /** The header's own menu, which is there before any book is. */
  moreOpen: Schema.Boolean,
  infoPage: InfoPage,
  settings: SettingsModel,
  presence: PresenceModel,
  upload: UploadModel,
  invite: InviteModel,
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
const RequestedSignOut = m("RequestedSignOut");
export const OpenedOverlay = m("OpenedOverlay", { overlay: Overlay });
export const ClosedOverlay = m("ClosedOverlay");
const ChangedRenameDraft = m("ChangedRenameDraft", { draft: Schema.NullOr(Schema.String) });
const CommittedRename = m("CommittedRename");
const ChoseExpandedPane = m("ChoseExpandedPane", { pane: ExpandedPane });
const ChangedSplitDrag = m("ChangedSplitDrag", { dragging: Schema.Boolean });
const MovedSplitDivider = m("MovedSplitDivider", { share: Schema.Number });
export const ChangedOnline = m("ChangedOnline", { online: Schema.Boolean });
const ReturnedToTab = m("ReturnedToTab");
const ShowedMoreMenu = m("ShowedMoreMenu", { open: Schema.Boolean });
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
  lastSourceId: Schema.NullOr(Schema.String),
});
export const FailedGroup = m("FailedGroup", { groupRef: Schema.String, reason: ClubError });
export const SelectedBook = m("SelectedBook", { sourceId: Schema.String });
const RequestedBookRename = m("RequestedBookRename", {
  sourceId: Schema.String,
  title: Schema.String,
});
export const RenamedBook = m("RenamedBook", { group: GroupSummary });
export const SavedParsedBookTitle = m("SavedParsedBookTitle", { group: GroupSummary });
const CompletedShellAction = m("CompletedShellAction");
export type Message =
  | PaletteMessage
  | HomeMessage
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
  | typeof ShowedMoreMenu.Type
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
  | typeof MarkedBook.Type
  | typeof LoadedReadMarks.Type
  | typeof RequestedBookRename.Type
  | typeof RenamedBook.Type
  | typeof SavedParsedBookTitle.Type
  | typeof CompletedShellAction.Type;

/** A book sits outside the page's custom properties, in an iframe or on a canvas. */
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
  /** Leaves no history entry, so the back button cannot return to a spent invite. */
  replace: Navigation.replaceUrl,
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

/** Keyed by the cached identity because a cold start loads club and session at once. */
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

/** An invite names the book it was sent from, when there was one open. */
const bookInvite = (groupRef: string, open: ReaderWorkspace | null) =>
  open === null ? { groupRef } : { groupRef, sourceId: open.sourceId };

const viewerOf = ({ session }: Model): typeof PublicUser.Type | null =>
  session._tag === "AuthenticatedSession" ? session.user : null;

/** The preference decides how a book opens; the reader may have changed this one since. */
const progressShown = ({ settings }: Model, { progressShown: chosen }: ReaderWorkspace): boolean =>
  chosen ?? settings.prefs.reader.showProgress;

const NO_BOOKS: ReadonlySet<string> = new Set();

const readBooks = ({ currentGroup, readMarks }: Model): ReadonlySet<string> =>
  new Set(
    readMarks
      .filter(({ groupId, read }) => read && groupId === currentGroup?.groupId)
      .map(({ sourceId }) => sourceId),
  );

/** The open book is always listed, so the list still says where the reader is. */
const hiddenBooks = (model: Model): ReadonlySet<string> =>
  model.settings.prefs.reader.hideReadBooks
    ? new Set([...readBooks(model)].filter((sourceId) => sourceId !== model.reader?.sourceId))
    : NO_BOOKS;

const applicationUserCommands = (model: Model): readonly UserCommand<Message>[] => {
  const signedIn = viewerOf(model) !== null;
  const commands: UserCommand<Message>[] = [
    {
      id: "app.settings",
      title: "Settings",
      category: "App",
      keywords: ["preferences"],
      message: OpenedSettings({ category: null }),
    },
    {
      id: "app.info",
      title: "About and release log",
      category: "App",
      message: OpenedOverlay({ overlay: "info" }),
    },
    {
      id: "app.home",
      title: "Go to home",
      category: "App",
      keywords: ["home", "your clubs"],
      message: RequestedUrl({ href: hrefFor(Home()) }),
    },
    signedIn
      ? { id: "app.sign-out", title: "Sign out", category: "App", message: RequestedSignOut() }
      : {
          id: "app.sign-in",
          title: "Sign in",
          category: "App",
          message: ChoseLoginStep({ step: "email" }),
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
      ...model.groups
        .filter(({ groupId }) => groupId !== model.currentGroup?.groupId)
        .map((group) => ({
          id: `club.${group.groupId}`,
          title: group.displayName,
          category: "Clubs",
          keywords: ["switch to club", "group"],
          message: RequestedUrl({ href: clubHref(group) }),
        })),
    );
  const group = model.currentGroup;
  if (group === null || model.membership?.isMember !== true) return commands;
  commands.push(
    {
      id: "settings.notes",
      title: "Note settings",
      category: "Settings",
      keywords: ["preferences"],
      message: OpenedSettings({ category: "notes" }),
    },
    {
      id: "club.profile",
      title: "Your name and picture",
      category: "This club",
      keywords: ["club profile", "avatar", "user settings"],
      message: OpenedSettings({ category: "you" }),
    },
    {
      id: "club.people",
      title: "People and books",
      category: "This club",
      keywords: ["members", "manage books", "roster"],
      message: OpenedPresence({ groupRef: groupUrlName(group) }),
    },
  );
  // A club without a book is already on the page that adds one.
  if (signedIn && can(model, GroupAction.UploadBook) && group.sources.length > 0)
    commands.push({
      id: "club.upload",
      title: "Add a book",
      category: "This club",
      keywords: ["upload book", "pdf", "epub"],
      message: OpenedOverlay({ overlay: "upload" }),
    });
  if (signedIn && can(model, GroupAction.InviteMember))
    commands.push({
      id: "club.invite",
      title: "Invite people",
      category: "This club",
      keywords: ["invite link", "share"],
      message: OpenedInvite(bookInvite(groupUrlName(group), model.reader)),
    });
  if (can(model, GroupAction.RenameClub))
    commands.push({
      id: "club.rename",
      title: "Rename club",
      category: "This club",
      message: ChangedRenameDraft({ draft: group.displayName }),
    });
  if (model.reader !== null) {
    const shown = progressShown(model, model.reader);
    const singlePage = model.settings.prefs.reader.pdfPageLayout === "single";
    commands.push(
      {
        id: "reader.settings",
        title: "Reading settings",
        category: "Settings",
        keywords: ["reader"],
        message: OpenedSettings({ category: "reading" }),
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
      {
        id: "reader.progress",
        title: shown ? "Hide progress bar" : "Show progress bar",
        category: "Reader",
        keywords: ["page number", "go to page", "bookmarks"],
        binding: { key: "p", modifier: "none" },
        message: ShowedReaderProgress({ shown: !shown || model.reader.barsHidden }),
      },
    );
    if (signedIn) {
      const { sourceId } = model.reader;
      const isRead = readBooks(model).has(sourceId);
      commands.push({
        id: "reader.read",
        title: isRead ? "Mark book as unread" : "Mark book as read",
        category: "Reader",
        keywords: ["finished"],
        message: MarkedBook({ sourceId, read: !isRead }),
      });
    }
    if (model.viewport === "wide")
      commands.push(
        {
          id: "workspace.step-left",
          title: "Expand notes pane",
          category: "Reader",
          binding: { key: "ArrowLeft", modifier: "shift", whileTyping: true },
          message: ChoseExpandedPane({ pane: stepExpandedPane(model.expandedPane, "left") }),
        },
        {
          id: "workspace.step-right",
          title: "Expand reader pane",
          category: "Reader",
          binding: { key: "ArrowRight", modifier: "shift", whileTyping: true },
          message: ChoseExpandedPane({ pane: stepExpandedPane(model.expandedPane, "right") }),
        },
        {
          id: "workspace.notes",
          title: model.expandedPane === "left" ? "Show notes" : "Hide notes",
          category: "Reader",
          keywords: ["reader only"],
          message: ChoseExpandedPane({ pane: model.expandedPane === "left" ? null : "left" }),
        },
        {
          id: "workspace.reader",
          title: model.expandedPane === "right" ? "Show reader" : "Hide reader",
          category: "Reader",
          keywords: ["notes only"],
          message: ChoseExpandedPane({ pane: model.expandedPane === "right" ? null : "right" }),
        },
        ...(model.expandedPane === null
          ? []
          : [
              {
                id: "workspace.split",
                title: "Show split view",
                category: "Reader",
                message: ChoseExpandedPane({ pane: null }),
              },
            ]),
      );
    else
      commands.push(
        {
          id: "workspace.notes",
          title: "Show notes",
          category: "Reader",
          keywords: ["hide reader"],
          message: SwitchedReaderPane({ pane: "notes" }),
        },
        {
          id: "workspace.reader",
          title: "Show reader",
          category: "Reader",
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
          title: book.title ?? "Untitled book",
          category: "Books",
          detail: group.displayName,
          keywords: ["switch to book", book.kind],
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

const paletteSections = (model: Model) =>
  commandSections(discoverUserCommands(model), model.palette);

const paletteCommands = (model: Model): readonly UserCommand<Message>[] =>
  paletteSections(model).flatMap(({ commands }) => commands);

/** Settings fill the notes pane when there is one, so the book shows what each changes. */
const settingsDocked = ({ overlay, viewport, reader: open }: Model): boolean =>
  overlay === "settings" && viewport === "wide" && open !== null;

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
  home: closedHome,
  currentGroup: null,
  membership: null,
  members: [],
  clubError: null,
  pendingInvite: null,
  pendingLinkedBook: null,
  pendingJump: null,
  reader: null,
  readMarks: [],
  overlay: null,
  palette: initialPaletteModel(),
  moreOpen: false,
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

const tellReader = (model: Model, message: ReaderMessage): Next => {
  if (model.reader === null) return [model, []];
  const [told, commands] = updateReader(model.reader, message);
  return [{ ...model, reader: told }, commands];
};

/** A role changed by someone else arrives with the presence, ahead of any reload. */
const withLiveRole = (model: Model, peers: Model["notes"]["peers"]): Model => {
  const role = peers.find(({ id }) => id === viewerOf(model)?.id)?.role;
  return role === undefined || model.membership?.isMember !== true
    ? model
    : { ...model, membership: { ...model.membership, role } };
};

const updateNotesSlice = (previous: Model, message: NotesMessage): Next => {
  const model =
    message._tag === "ChangedNoteAgentPresence" ? withLiveRole(previous, message.peers) : previous;
  const [notes, commands] = updateNotes(model.notes, message);
  // These ask for the notes, which docked settings would be covering.
  const uncovers =
    (message._tag === "AttachedNoteHighlight" || message._tag === "FocusedNoteHighlight") &&
    settingsDocked(model);
  return combine({ ...model, notes, overlay: uncovers ? null : model.overlay }, [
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

/** A reply can outlive the navigation that made it stale, and adopting it would
 *  point `currentGroup`, and with it the note socket, at a club already left. */
const routeShowsClub = (model: Model, publicId: string | null): boolean =>
  publicId !== null &&
  model.route._tag === "Club" &&
  publicIdFromGroupUrl(model.route.groupRef) === publicId;

const outsideClubs = {
  currentGroup: null,
  membership: null,
  members: [],
  reader: null,
  upload: initialUploadModel(),
};

/** A jump held for a book belongs to the page it was made on, so none carries over. */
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
      pendingInvite: invite,
      pendingLinkedBook: book,
      ...(alreadyShowing ? undefined : outsideClubs),
    },
    [LoadGroup({ groupRef })],
  ];
};

/** What the reader just asked to see is in the notes, so they cannot stay hidden. */
const withNotesPane = (model: Model): Model =>
  model.expandedPane === "left" ? { ...model, expandedPane: null } : model;

const commitSelection = (
  model: Model,
  selection: ReaderSelection,
  sourceId: string,
  intent: "note" | "highlight",
): Next => {
  const highlight = selectionHighlight(sourceId, selection);
  return intent === "highlight"
    ? updateNotesSlice(model, SubmittedNoteOperation({ op: highlightNoteOp(sourceId, highlight) }))
    : updateNotesSlice(withNotesPane(model), AttachedNoteHighlight({ highlight }));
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
      if (message._tag === "ClickedEpubHighlight")
        return updateNotesSlice(
          withNotesPane(current),
          FocusedNoteHighlight({ highlightId: message.highlightId }),
        );
      if (message._tag === "SwitchedReaderPane")
        return updateNotesSlice(current, ClosedConversation());
      return message._tag === "CommittedReaderSelection" && before.selection !== null
        ? commitSelection(current, before.selection, before.sourceId, message.intent)
        : saveParsedTitle(before)(current);
    },
  ]);
};

const openBook = (model: Model, group: GroupSummary, sourceId: string): Next => {
  const meta = group.sourceMeta[sourceId];
  if (meta === undefined) return [model, []];
  const open = model.reader;
  // Reopening it would reset the reader to loading, but the Mount is keyed by the
  // same book and would never report it ready. The slug follows the name, so only
  // the id says it is the same club.
  if (open?.sourceId === sourceId && publicIdFromGroupUrl(open.groupRef) === group.publicId) {
    return [{ ...model, reader: { ...open, openMenu: null } }, []];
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
  const { pdfPageLayout: layout, margins, smartArrows } = model.settings.prefs.reader;
  const [relaid, commands] =
    model.reader === null || (model.reader.layout === layout && model.reader.margins === margins)
      ? [model, []]
      : tellReader(model, ChangedReaderLayout({ layout, margins }));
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
    // `appearance` is only replaced when it changes, so identity tells.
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
    case "DeletedClub": {
      const publicId = publicIdFromGroupUrl(message.groupRef);
      const [remaining, remembering] = withGroups(
        withPresence,
        model.groups.filter((group) => group.publicId !== publicId),
      );
      return routeShowsClub(model, publicId)
        ? [
            { ...remaining, ...outsideClubs, overlay: null },
            [...commands, ...remembering, replaceUrl(hrefFor(Home()))],
          ]
        : [remaining, [...commands, ...remembering]];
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
    reconcileHome,
  ]);

const withGroups = (model: Model, groups: readonly GroupSummary[]): Next => [
  { ...model, groups },
  model.session._tag === "AuthenticatedSession"
    ? [RememberGroups({ userId: model.session.user.id, groups })]
    : [],
];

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
    return withGroups(model, groups);
  };

/** A draft, its filters and the notes behind them belong to one reader in one
 *  club, and must not follow them into another. */
const reconcileNotesOwner: Step = (model) => {
  const viewer = viewerOf(model);
  if (viewer === null || model.currentGroup === null) return [model, []];
  const [notes, commands] = openNotesFor(model.notes, `${viewer.id}:${model.currentGroup.groupId}`);
  return notes === model.notes ? [model, []] : [{ ...model, notes }, commands];
};

/** A reader still loading cannot resolve an anchor. */
const reconcilePendingJump: Step = (model) => {
  const { pendingJump, reader: currentReader } = model;
  return pendingJump === null ||
    currentReader?.sourceId !== pendingJump.sourceId ||
    currentReader.loading
    ? [model, []]
    : tellReader({ ...model, pendingJump: null }, JumpedToHighlight(pendingJump));
};

/** Home holds one visit of one reader, so nothing on it outlives either. */
const reconcileHome: Step = (model) => {
  const viewer = viewerOf(model);
  const [home, commands] =
    model.route._tag === "Home" && viewer !== null
      ? settleHome(model.home, viewer.id, model.groups)
      : [closedHome, []];
  return home === model.home ? [model, []] : [{ ...model, home }, commands];
};

const jumpToHighlight = ({ anchor, sourceId }: NoteHighlight): Message =>
  JumpedToHighlight({ anchor, sourceId });

const nobodySignedIn = (model: Model): Model => ({
  ...model,
  session: AnonymousSession(),
  groups: [],
  groupsStatus: "idle",
  readMarks: [],
  account: initialAccountModel(),
});

const updateSlices = (model: Model, message: Message): Next => {
  switch (message._tag) {
    case "ToggledCommandPalette": {
      const { session, palette } = model;
      if (palette.open) return [{ ...model, palette: { ...palette, open: false } }, []];
      const opened = {
        ...model,
        moreOpen: false,
        palette: { ...palette, open: true, query: "", selected: 0, pointer: null },
      };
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
    case "PointedAtCommand": {
      const { index, pointer } = message;
      const { palette } = model;
      const moved = palette.pointer !== null && palette.pointer !== pointer;
      return [
        { ...model, palette: { ...palette, pointer, selected: moved ? index : palette.selected } },
        [],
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
      // Sizing takes several presses, so its buttons leave the menu they are in open.
      const moreOpen = model.moreOpen && command.id.startsWith("reader.zoom");
      // A shortcut or a button is no search, and a page turn would outrank them all.
      if (!palette.open) return updateSlices({ ...model, moreOpen }, command.message);
      const history = rememberCommand(palette.history, command.id);
      return combine(
        {
          ...model,
          moreOpen,
          // The palette takes the overlay it covered away with it.
          overlay: null,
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
    const [switched, commands] = updateSlices(model, SelectedBook({ sourceId: message.sourceId }));
    return [
      { ...switched, pendingJump: { sourceId: message.sourceId, anchor: message.anchor } },
      commands,
    ];
  }
  if (isReaderMessage(message)) return updateReaderSlice(model, message);
  if (message._tag === "FollowedNoteReference") {
    // Following a reference is clicking the note it names.
    return combine(model, [
      (current) => updateNotesSlice(current, message),
      (current) => {
        const { notes } = current.notes;
        const target = notes.find((note) => note.seq === message.seq);
        const byId = new Map(notes.map((note) => [note.id, note] as const));
        const highlight = target === undefined ? null : effectiveHighlight(target, byId);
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
  if (isHomeMessage(message)) {
    const [home, commands] = updateHome(model.home, message);
    return [{ ...model, home }, commands];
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
        groups:
          sameReader && model.groups.length > 0 ? model.groups : cachedGroups(message.user.id),
        groupsStatus: "loading" as const,
        readMarks: localReadMarks(message.user.id),
        account: sameReader ? model.account : initialAccountModel(),
        login: initialLoginModel(signingIn ? "done" : "email"),
      };
      return [
        clubToRefresh === null
          ? signedIn
          : {
              ...signedIn,
              membership: null,
              members: [],
              clubError: null,
              // A file still waiting here was another reader's.
              upload: initialUploadModel(),
            },
        [
          LoadGroups({ userId: message.user.id }),
          ...(clubToRefresh === null ? [] : [LoadGroup({ groupRef: clubToRefresh })]),
          LoadUserPrefs(),
          SyncReadMarks({ userId: message.user.id }),
          ...(signingIn ? [CloseLoginAfterSuccess()] : []),
        ],
      ];
    }
    case "SessionExpired":
      return model.session._tag === "AuthenticatedSession"
        ? [
            {
              ...nobodySignedIn(model),
              // Anywhere but in a club the page itself becomes the form.
              overlay: model.currentGroup === null ? null : "login",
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
    case "ShowedMoreMenu":
      return [{ ...model, moreOpen: message.open }, []];
    case "ChangedRenameDraft":
      return tellReader({ ...model, renameDraft: message.draft }, ClosedReaderMenus());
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
          // A drag never turns a resize into the disappearance of either pane.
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
      // Everything held from cache is stale by now.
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
      return [
        model,
        model.session._tag === "AuthenticatedSession"
          ? [LoadUserPrefs(), SyncReadMarks({ userId: model.session.user.id })]
          : [],
      ];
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
      // Dropping the spent token is a URL change, so the club loads again through it.
      if (!routeShowsClub(model, message.group.publicId)) return [model, []];
      return [
        { ...model, currentGroup: message.group },
        [replaceUrl(clubHref(message.group, model.pendingLinkedBook))],
      ];
    case "LoadedGroup": {
      if (model.route._tag !== "Club" || model.route.groupRef !== message.groupRef) {
        return [model, []];
      }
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
          upload: model.upload.status === "added" ? initialUploadModel() : model.upload,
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
        : openBook(
            { ...model, overlay: model.overlay === "presence" ? null : model.overlay },
            model.currentGroup,
            message.sourceId,
          );
    case "MarkedBook": {
      const viewer = viewerOf(model);
      const { currentGroup: group, membership } = model;
      if (viewer === null || group === null || membership?.isMember !== true) return [model, []];
      const { sourceId, read } = message;
      const ref = { userId: viewer.id, groupId: group.groupId, sourceId };
      return combine(model, [
        run(SaveReadMark({ ...ref, read })),
        (current) =>
          current.reader?.sourceId === sourceId
            ? tellReader(current, AnsweredReadPrompt())
            : [current, []],
      ]);
    }
    case "LoadedReadMarks":
      return isCurrentUser(model, message.userId)
        ? [{ ...model, readMarks: message.marks }, []]
        : [model, []];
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

/** Every part takes part in the resource key, so a club switch or a role change
 *  releases the old socket and acquires a new one. */
const modelToNoteAgentRequirements = (model: Model): Option.Option<NoteAgentRequirements> =>
  model.currentGroup === null ||
  model.session._tag !== "AuthenticatedSession" ||
  model.membership?.isMember !== true
    ? Option.none()
    : Option.some({
        groupId: model.currentGroup.groupId,
        author: { id: model.session.user.id, name: model.session.user.name },
        role: model.membership.role ?? "visitor",
      });

const noteAgentResources = makeNoteAgentResources(modelToNoteAgentRequirements);

const noteAgentSubscriptions = makeNoteAgentSubscriptions<Model>(
  (model) => model.notes.connectionKey,
);

const isCovered = (model: Model): boolean =>
  model.palette.open || (model.overlay !== null && !settingsDocked(model));

/** Named so that one dialog taking another's place is a change. */
const openDialog = ({ palette, overlay }: Model): string | null =>
  palette.open ? "palette" : overlay;

const readerSubscriptions = makeReaderSubscriptions<Model>(
  (model) => model.reader,
  (model) => !isCovered(model),
);
const commandShortcutSubscriptions = makeCommandShortcutSubscriptions(
  discoverUserCommands,
  (model: Model) => !isCovered(model),
);
const notesSubscriptions = makeNotesSubscriptions<Model>((model) => model.notes);
const paletteSubscriptions = makePaletteSubscriptions<Model>((model) => model.palette);

/** The page of a club without a book is the upload view itself. */
const awaitsFirstBook = ({ route, currentGroup }: Model): boolean =>
  route._tag === "Club" && currentGroup?.sources.length === 0;

const uploadSubscriptions = makeUploadSubscriptions<Model>(
  (model) => model.upload,
  (model) =>
    model.overlay === "upload" || (awaitsFirstBook(model) && can(model, GroupAction.UploadBook)),
);
const homeSubscriptions = makeHomeSubscriptions<Model>((model) => model.home);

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
  viewport: Subscription.persistent(
    Subscription.fromEvent<MediaQueryListEvent, Message>({
      target: () => globalThis.matchMedia(MOBILE_VIEWPORT_QUERY),
      type: "change",
      toMessage: (event) => ResizedViewport({ viewport: event.matches ? "narrow" : "wide" }),
    }),
  ),
  dialogKeys: entry(
    { open: Schema.Boolean },
    {
      modelToDependencies: (model) => ({ open: openDialog(model) !== null }),
      dependenciesToStream: ({ open }) =>
        open
          ? Stream.merge(dialogKeyStream<Message>(ClosedOverlay()), returnFocusStream)
          : Stream.empty,
    },
  ),
  dialogFocus: entry(
    { dialog: Schema.NullOr(Schema.String) },
    {
      modelToDependencies: (model) => ({ dialog: openDialog(model) }),
      dependenciesToStream: ({ dialog }) => (dialog === null ? Stream.empty : enterDialogStream),
    },
  ),
  overlayDismissal: entry(
    { covered: Schema.Boolean },
    {
      modelToDependencies: (model) => ({ covered: isCovered(model) }),
      dependenciesToStream: ({ covered }) =>
        covered ? pressOutsideModalStream<Message>(ClosedOverlay()) : Stream.empty,
    },
  ),
  moreMenuDismissal: entry(
    { open: Schema.Boolean },
    {
      modelToDependencies: (model) => ({ open: model.moreOpen }),
      dependenciesToStream: ({ open }) =>
        open
          ? Stream.merge(
              dialogKeyStream<Message>(ShowedMoreMenu({ open: false })),
              pressOutsideStream<Message>(".more-menu", ShowedMoreMenu({ open: false })),
            )
          : Stream.empty,
    },
  ),
  splitDrag: entry(
    { dragging: Schema.Boolean },
    {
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

const subscriptions = {
  ...shellSubscriptions,
  ...paletteSubscriptions,
  ...noteAgentSubscriptions,
  ...notesSubscriptions,
  ...readerSubscriptions,
  ...commandShortcutSubscriptions,
  ...uploadSubscriptions,
  ...homeSubscriptions,
};

const paneClass = (base: string, hidden: boolean): string =>
  hidden ? `${base} split-pane--hidden` : base;

/** The bar and the panes under it are split at the same place. */
const splitClass = (reader: ReaderWorkspace | null): string =>
  `workspace-layout-track${reader?.spreadPaneExpanded ? " split-spread" : ""}`;
const splitStyle = (model: Model, h: HtmlBuilder<Message>) =>
  h.Style({ "--notes-share": `${100 - model.splitShare}%` });

const notesPanelLazy = createLazy();

const notesContext = (
  sourceId: string,
  groupRef: string,
  viewerId: string,
  group: GroupSummary | null,
  role: GroupRole,
  canWrite: boolean,
  prefs: Model["settings"]["prefs"]["notes"],
  members: Model["members"],
  narrow: boolean,
): NotesViewContext<Message> => {
  const membersById = new Map(members.map((member) => [member.id, member]));
  return {
    sourceId,
    groupRef,
    jumpToHighlight,
    viewer: { id: viewerId, name: membersById.get(viewerId)?.name ?? "You", role },
    canWrite,
    showTags: prefs.showHashtags,
    extractTags: prefs.hashtagsAddTags,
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
    bookTitles: bookTitles(group),
    narrow,
  };
};

const bookTitles = (group: GroupSummary | null): ReadonlyMap<string, string> =>
  new Map((group ? books(group) : []).map(({ id, title }) => [id, title ?? "Untitled book"]));

const notesPanelView = (
  notes: Model["notes"],
  h: HtmlBuilder<Message>,
  ...context: Parameters<typeof notesContext>
): Html => notesView(notes, notesContext(...context), h);

const readerContext = (model: Model, activeReader: ReaderWorkspace): ReaderViewContext<Message> => {
  const { currentGroup: group } = model;
  const narrow = model.viewport === "narrow";
  const command = (id: string): Message => InvokedUserCommand({ id });
  const shown = progressShown(model, activeReader);
  return {
    books: group === null ? [] : books(group),
    hiddenBooks: hiddenBooks(model),
    openBookRead: readBooks(model).has(activeReader.sourceId),
    title: group?.bookTitles[activeReader.sourceId] ?? activeReader.title,
    onSelectBook: (sourceId) => command(`book.${group?.groupId}.${sourceId}`),
    onCommand: command,
    onRenameBook: can(model, GroupAction.RenameBook)
      ? (sourceId, title) => RequestedBookRename({ sourceId, title })
      : null,
    onRenameClub: can(model, GroupAction.RenameClub) ? command("club.rename") : null,
    onAddBook: can(model, GroupAction.UploadBook) ? command("club.upload") : null,
    onChangeLayout: (pdfPageLayout) => ChangedPrefs({ patch: { reader: { pdfPageLayout } } }),
    narrow,
    notesHidden: narrow ? null : model.expandedPane === "left",
    progressShown: shown,
    notePlaces: shown ? notePlaces(model.notes.notes, activeReader.sourceId) : [],
    colors: resolveThemeTokens(model.settings.prefs.appearance),
  };
};

const workspaceLayoutView = (
  model: Model,
  activeReader: ReaderWorkspace,
  context: ReaderViewContext<Message>,
  groupRef: string,
  h: HtmlBuilder<Message>,
): Html => {
  const { narrow } = context;
  const viewerId = viewerOf(model)?.id ?? "";
  // Every argument is the Model's own reference or a primitive, so the panel is
  // rebuilt only when something it shows changed.
  const panelContext = [
    activeReader.sourceId,
    groupRef,
    viewerId,
    model.currentGroup,
    model.membership?.role ?? "visitor",
    model.membership?.isMember === true,
    model.settings.prefs.notes,
    model.members,
    narrow,
  ] as const;
  const notes = notesPanelLazy(notesPanelView, [model.notes, h, ...panelContext]);
  const dock = narrow
    ? notesDockView(model.notes, notesContext(...panelContext), activeReader.pane === "reader", h)
    : null;
  const hideReader = !model.splitDragging && model.expandedPane === "right";
  const hideNotes = !model.splitDragging && model.expandedPane === "left";
  const track = h.div(
    [
      h.Class(narrow ? "workspace-layout-track pager-track" : splitClass(activeReader)),
      ...(narrow ? [] : [splitStyle(model, h)]),
      ...(narrow && activeReader.pane === "notes"
        ? [h.Style({ transform: "translateX(-100%)" })]
        : dock !== null && model.notes.dock.bookLift > 0
          ? [h.Style({ transform: `translateY(-${model.notes.dock.bookLift}px)` })]
          : []),
    ],
    [
      h.div(
        [
          h.Key("reader"),
          h.Class(narrow ? "pager-page" : paneClass("split-pane split-pane--reader", hideReader)),
          ...(narrow ? [] : [h.AriaHidden(hideReader)]),
        ],
        [readerView<Message>(activeReader, context, h)],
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
          ...(narrow ? [] : [h.AriaHidden(hideNotes)]),
        ],
        [notes, settingsDocked(model) ? settingsOverlayView(model, h) : null],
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
        // Keeps a drag that starts on the divider from being taken by the book.
        model.splitDragging ? h.div([h.Class("split-overlay")], []) : null,
      ],
    );
  }
  const count = notesInScope(model.notes, activeReader.sourceId).length;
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
      dock,
      h.div(
        [h.Class("pager-tabs")],
        [pageTab("reader", "Reader"), pageTab("notes", count === 0 ? "Notes" : `Notes ${count}`)],
      ),
    ],
  );
};

const settingsOverlayView = (model: Model, h: HtmlBuilder<Message>): Html =>
  settingsView(
    model.settings,
    {
      club: model.currentGroup === null ? null : settingsClub(model, model.currentGroup),
      signedIn: viewerOf(model) !== null,
      docked: settingsDocked(model),
      onClose: ClosedOverlay(),
      accountSection: accountView(model.account, h),
    },
    h,
  );

const overlayView = (model: Model, h: HtmlBuilder<Message>): Html | null => {
  const group = model.currentGroup;
  switch (model.overlay) {
    case "login":
      return loginView(model.login, h);
    case "info":
      return infoView(model.infoPage, ClosedOverlay(), h);
    case "settings":
      return settingsDocked(model) ? null : settingsOverlayView(model, h);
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
              openSourceId: model.reader?.sourceId ?? null,
              invite: model.invite,
              settings: model.settings,
              readBooks:
                viewerOf(model) !== null && model.membership?.isMember === true
                  ? readBooks(model)
                  : null,
              hiddenBooks: hiddenBooks(model),
              hiddenNotes: hiddenNotesView(
                model.notes,
                { groupRef: groupUrlName(group), bookTitles: bookTitles(group) },
                h,
              ),
              onMarkBook: (sourceId, read) => MarkedBook({ sourceId, read }),
              onOpenBook: (sourceId) => SelectedBook({ sourceId }),
              onAddBook: InvokedUserCommand({ id: "club.upload" }),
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
      return null;
  }
};

const commandPaletteView = (model: Model, h: HtmlBuilder<Message>): Html =>
  paletteView(
    model.palette,
    paletteSections(model),
    ClosedOverlay(),
    model.groupsStatus === "loading"
      ? "Updating clubs and books…"
      : model.groupsStatus === "failed"
        ? "Couldn't refresh clubs and books. Showing saved commands."
        : null,
    h,
  );

const settingsClub = (model: Model, group: GroupSummary) => {
  const viewerId = viewerOf(model)?.id ?? "";
  const me = model.members.find((member) => member.id === viewerId);
  const profile =
    me?.avatarImageId === undefined
      ? { id: viewerId, displayName: me?.name ?? "You" }
      : { id: viewerId, displayName: me.name, avatarImageId: me.avatarImageId };
  return { groupId: group.groupId, name: group.displayName, profile };
};

const clubTitleView = (model: Model, h: HtmlBuilder<Message>): Html =>
  model.renameDraft === null
    ? h.h1([h.Class("truncate")], [model.currentGroup?.displayName ?? "Bookclub"])
    : inlineEditView<Message>(h, {
        className: "topbar-title-edit",
        label: "club name",
        value: model.renameDraft,
        onInput: (draft) => ChangedRenameDraft({ draft }),
        onCommit: CommittedRename(),
        onCancel: ChangedRenameDraft({ draft: null }),
      });

const backToClubs = (className: string, h: HtmlBuilder<Message>): Html =>
  h.a([h.Class(className), h.Href(hrefFor(Home())), h.AriaLabel("back to your clubs")], ["\u2039"]);

const moreMenuView = (model: Model, view: Html, narrow: boolean, h: HtmlBuilder<Message>): Html => {
  const item = (text: string, id: string) => ({ text, onClick: InvokedUserCommand({ id }) });
  return h.div(
    [h.Class("more-menu reader-menu")],
    [
      toolView(
        h,
        {
          title: "More",
          expanded: model.moreOpen,
          onClick: ShowedMoreMenu({ open: !model.moreOpen }),
        },
        moreIconView(h),
      ),
      model.moreOpen
        ? h.div(
            [h.Class("popover")],
            [
              view,
              menuView<Message>(
                h,
                "More",
                [
                  [
                    narrow ? item("People", "club.people") : null,
                    view === null ? null : item("Hide bars", "reader.chrome-hide"),
                    {
                      text: "Commands",
                      onClick: ToggledCommandPalette(),
                      shortcut: narrow ? undefined : "\u2318K",
                    },
                    item("Settings", "app.settings"),
                    item("About", "app.info"),
                  ],
                ],
                "menu",
              ),
            ],
          )
        : null,
    ],
  );
};

/** One bar over both panes, split where they are. Whatever its pane is not on
 *  screen for is left out, and a phone shows one pane at a time. */
const workspaceHeaderView = (
  model: Model,
  open: { readonly reader: ReaderWorkspace; readonly context: ReaderViewContext<Message> } | null,
  h: HtmlBuilder<Message>,
): Html => {
  const narrow = model.viewport === "narrow";
  const hidden = open === null || model.splitDragging ? null : model.expandedPane;
  const showsBook = narrow ? open?.reader.pane !== "notes" : hidden !== "right";
  const showsNotes = narrow ? !showsBook : hidden !== "left" && !settingsDocked(model);
  const count = open === null ? 0 : notesInScope(model.notes, open.reader.sourceId).length;
  const filter = toolView(
    h,
    {
      title: "Note filters",
      expanded: isNoteFilterOpen(model.notes),
      onClick: ToggledNoteFilter(),
    },
    filterIconView(h),
  );
  return h.header(
    [
      h.Class(
        `topbar${hidden === null ? "" : ` topbar--expanded-${hidden}`}${
          model.splitDragging ? " is-dragging" : ""
        }${open?.reader.spreadPaneExpanded ? " split-spread" : ""}`,
      ),
      splitStyle(model, h),
    ],
    [
      h.div(
        [h.Class("topbar-reader")],
        [
          backToClubs("topbar-home", h),
          h.div(
            [h.Class("topbar-titles")],
            [
              clubTitleView(model, h),
              open === null ? null : bookMenuView<Message>(open.reader, open.context, h),
            ],
          ),
          h.span([h.Class("spacer")], []),
          ...(open === null
            ? []
            : showsBook
              ? readerToolsView<Message>(open.reader, open.context, h)
              : narrow
                ? [filter]
                : [
                    toolView(
                      h,
                      {
                        title: "Show reader",
                        onClick: InvokedUserCommand({ id: "workspace.reader" }),
                      },
                      notesPaneIconView(h),
                    ),
                  ]),
          narrow
            ? moreMenuView(
                model,
                open !== null && showsBook
                  ? viewControlsView<Message>(open.reader, open.context, h)
                  : null,
                narrow,
                h,
              )
            : null,
        ],
      ),
      narrow
        ? null
        : h.div(
            [h.Class("topbar-club")],
            [
              showsNotes
                ? h.h2(
                    [h.Class("label")],
                    ["Notes", count === 0 ? null : h.small([], [` ${count}`])],
                  )
                : null,
              h.span([h.Class("spacer")], []),
              showsNotes && open !== null ? filter : null,
              presenceIndicatorView(
                model.members,
                model.notes.peers,
                InvokedUserCommand({ id: "club.people" }),
                h,
              ),
              moreMenuView(model, null, narrow, h),
            ],
          ),
    ],
  );
};

const workspaceView = (
  current: Model,
  activeReader: ReaderWorkspace,
  groupRef: string,
  h: HtmlBuilder<Message>,
): Html => {
  // Both panes show while settings have one of them.
  const model = settingsDocked(current) ? { ...current, expandedPane: null } : current;
  const context = readerContext(model, activeReader);
  // The handle that brings the bars back is under the book, so they only hide with it there.
  const bookShown = context.narrow
    ? activeReader.pane === "reader"
    : model.expandedPane !== "right";
  return h.div(
    [h.Class(activeReader.barsHidden && bookShown ? "app app--bars-hidden" : "app")],
    [
      workspaceHeaderView(model, { reader: activeReader, context }, h),
      workspaceLayoutView(model, activeReader, context, groupRef, h),
    ],
  );
};

const homeTopButtons = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.div(
    [h.Class("home-top-buttons")],
    [
      viewerOf(model) === null
        ? null
        : toolView<Message>(
            h,
            { title: "Settings", onClick: InvokedUserCommand({ id: "app.settings" }) },
            settingsIconView(h),
          ),
      toolView<Message>(
        h,
        { title: "About", onClick: InvokedUserCommand({ id: "app.info" }) },
        infoIconView(h),
      ),
    ],
  );

const accountLine = (email: string, h: HtmlBuilder<Message>): Html =>
  h.div(
    [h.Class("home-account")],
    [
      h.span([h.Class("login-email truncate")], [email]),
      buttonView(
        h,
        {
          className: "login-link plain-button",
          onClick: InvokedUserCommand({ id: "app.sign-out" }),
        },
        ["sign out"],
      ),
    ],
  );

const clubList = (model: Model, h: HtmlBuilder<Message>): Html | null => {
  const { groups, groupsStatus } = model;
  if (groups.length > 0) return contentsView(model.home, groups, h);
  return groupsStatus === "loading" ? loadingView(h, "loading--home-clubs") : null;
};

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
              h.Class("home-create-confirm primary-button"),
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
        { className: "home-action", onClick: InvokedUserCommand({ id: "app.create-club" }) },
        ["+ new club"],
      );

const wordmark = (h: HtmlBuilder<Message>): Html => h.h1([h.Class("home-title")], ["Bookclub"]);

const credit = (h: HtmlBuilder<Message>): Html =>
  h.div([h.Class("home-credit")], ["a project by Byron Li"]);

/** Home and a club's link both open here until someone has signed in. */
const signedOutView = (model: Model, h: HtmlBuilder<Message>): Html =>
  spreadView(
    h,
    homeTopButtons(model, h),
    [wordmark(h), credit(h)],
    h.div([h.Class("home-login")], [loginFormView(model.login, h)]),
  );

const homeView = (model: Model, h: HtmlBuilder<Message>): Html => {
  const { session, groupsStatus } = model;
  if (session._tag === "AnonymousSession") return signedOutView(model, h);
  if (session._tag === "LoadingSession")
    return spreadView(
      h,
      homeTopButtons(model, h),
      [wordmark(h), credit(h)],
      loadingView(h, "loading--page"),
    );
  return spreadView(
    h,
    homeTopButtons(model, h),
    [
      accountLine(session.user.email, h),
      wordmark(h),
      clubList(model, h),
      createClubView(model, h),
      model.newClub?.error
        ? h.p([h.Class("login-error"), h.Role("alert")], [model.newClub.error])
        : null,
      groupsStatus === "failed"
        ? h.span(
            [h.Class("home-status"), h.Role("status")],
            [model.groups.length > 0 ? "showing saved clubs" : "clubs unavailable"],
          )
        : null,
      credit(h),
    ],
    lastPageView(
      model.home,
      model.groups,
      resolveThemeTokens(model.settings.prefs.appearance).background,
      h,
    ),
  );
};

const clubMessageView = (
  model: Model,
  h: HtmlBuilder<Message>,
  title: string,
  body: string,
): Html =>
  spreadView(
    h,
    homeTopButtons(model, h),
    [backToClubs("home-back", h), h.h1([h.Class("home-title")], [title]), h.p([], [body])],
    null,
  );

const firstBookView = (model: Model, group: GroupSummary, h: HtmlBuilder<Message>): Html => {
  const groupRef = groupUrlName(group);
  return spreadView(
    h,
    homeTopButtons(model, h),
    [
      backToClubs("home-back", h),
      h.h1([h.Class("home-title")], [group.displayName]),
      model.membership !== null && !can(model, GroupAction.UploadBook)
        ? h.p([h.Class("home-status")], ["no book"])
        : null,
      can(model, GroupAction.InviteMember)
        ? buttonView(h, { className: "home-action", onClick: OpenedInvite({ groupRef }) }, [
            "invite",
          ])
        : null,
    ],
    model.membership === null
      ? loadingView(h, "loading--page")
      : can(model, GroupAction.UploadBook)
        ? addBookView(model.upload, groupRef, h)
        : null,
  );
};

/** So the page does not jump when the book arrives. */
const workspaceLoadingView = (model: Model, h: HtmlBuilder<Message>): Html => {
  const narrow = model.viewport === "narrow";
  return h.div(
    [h.Class("app")],
    [
      workspaceHeaderView(model, null, h),
      h.div(
        [h.Class(narrow ? "workspace-layout pager" : "workspace-layout split")],
        [
          h.div(
            [
              h.Class(narrow ? "workspace-layout-track pager-track" : splitClass(null)),
              splitStyle(model, h),
            ],
            [
              h.div(
                [h.Class(narrow ? "pager-page" : "split-pane split-pane--reader")],
                [
                  h.div(
                    [h.Class("reader")],
                    [
                      h.div(
                        [h.Class("reader-stage")],
                        [h.div([h.Class("reader-surface")], [loadingView(h, "loading--reader")])],
                      ),
                      h.div([h.Class("reader-handle")], []),
                    ],
                  ),
                ],
              ),
              narrow ? null : h.div([h.Class("split-divider"), h.AriaHidden(true)], []),
              h.div(
                [h.Class(narrow ? "pager-page" : "split-pane split-pane--notes")],
                [h.aside([h.Class("note-panel")], [loadingView(h, "loading--note-panel")])],
              ),
            ],
          ),
        ],
      ),
    ],
  );
};

const clubPageView = (model: Model, groupRef: string, h: HtmlBuilder<Message>): Html => {
  // A session that ends mid-book asks over the book, which keeps its place and any draft.
  if (model.session._tag === "AnonymousSession" && model.overlay !== "login")
    return signedOutView(model, h);
  if (model.clubError === "notfound") {
    return clubMessageView(model, h, "No such club", `"${groupRef}" doesn't exist.`);
  }
  if (model.clubError === "offline") {
    return clubMessageView(model, h, "You're offline", "This club isn't saved on this device.");
  }
  if (model.clubError === "failed") {
    return clubMessageView(model, h, "Couldn't open this club", "Reload the page to try again.");
  }
  const group = model.currentGroup;
  if (group === null || !routeShowsClub(model, group.publicId)) {
    return workspaceLoadingView(model, h);
  }
  if (model.membership !== null && !model.membership.isMember) {
    return clubMessageView(model, h, "Members only", "You need an invite to join this club.");
  }
  if (awaitsFirstBook(model)) return firstBookView(model, group, h);
  return model.reader === null
    ? workspaceLoadingView(model, h)
    : workspaceView(model, model.reader, groupRef, h);
};

const offlineBannerView = (h: HtmlBuilder<Message>): Html =>
  h.div([h.Class("offline-banner"), h.Role("status"), h.AriaLive("polite")], ["Offline"]);

export const shellView = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.div(
    [h.Class("foldkit-root")],
    [
      model.online ? null : offlineBannerView(h),
      model.route._tag === "Club"
        ? clubPageView(model, model.route.groupRef, h)
        : homeView(model, h),
      model.palette.open ? commandPaletteView(model, h) : overlayView(model, h),
      model.toasts.length === 0 ? null : toastViewportView(model.toasts, h),
    ],
  );

/** Every route change goes out as a URL and comes back through `onUrlChange`, so
 *  the address bar and the Model cannot disagree. */
const onUrlRequest = (request: Navigation.UrlRequest): Message =>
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
