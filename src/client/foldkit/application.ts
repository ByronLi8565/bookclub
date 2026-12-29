import { Duration, Effect, Option, Schema, Stream } from "effect";
import { Command, Navigation, Runtime, Subscription, Update, Url } from "foldkit";
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html";
import type { Highlight as NoteHighlight } from "../../shared/types/notes.ts";
import { m } from "foldkit/message";
import { ts } from "foldkit/schema";
import { GroupSummary, Membership, RosterEntry } from "../../shared/types/groups.ts";
import { PublicUser } from "../../shared/http/compatibility.ts";
import { PasskeyInfo } from "../../shared/types/passkeys.ts";
import { groupUrlName, publicIdFromGroupUrl } from "../../shared/groupUrls.ts";
import {
  currentSessionMode,
  makeNoteAgentResources,
  makeNoteAgentSubscriptions,
  type NoteAgentRequirements,
  type NoteAgentService,
} from "./resources/noteAgent.ts";
import { passkeyLogin, passkeysSupported, registerPasskey } from "../logic/auth/authClient.ts";
import { loginErrorMessage } from "../logic/auth/authMessages.ts";
import { AppRoute, Club, Home, hrefFor, routeOf } from "./routes.ts";
import { clubNameErrorMessage } from "../logic/groups/groupMessages.ts";
import { effectiveHighlight } from "../logic/notes/conversation.ts";
import { SESSION_EXPIRED_EVENT, isNative, setSessionToken } from "../logic/net/api.ts";
import { apiFailure } from "../logic/net/failure.ts";
import { bookclubClient, requestApi } from "../logic/net/bookclubClient.ts";
import {
  cachedGroupView,
  cachedGroups,
  cachedSessionUser,
  forgetSessionUser,
  rememberGroupView,
  rememberGroups,
  rememberSessionUser,
  watchForSignOut,
} from "./offlineCache.ts";
import { readLocalText, removeLocal, writeLocalText } from "../logic/storage.ts";
import { buttonView } from "./button.ts";
import { loadingView } from "./loading.ts";
import { escapeKeyStream, modalView, pressOutsideModalStream } from "./modal.ts";
import { settingsIconView } from "./icons.ts";
import { avatarImagePath } from "../../shared/types/profiles.ts";
import { books, sourceById } from "../../shared/sources.ts";
import { GroupAction, permits } from "../../shared/groupPermissions.ts";
import { stepExpandedPane } from "../logic/visibility.ts";
import {
  InfoModel,
  infoView,
  initialInfoModel,
  isInfoMessage,
  updateInfo,
  type InfoMessage,
} from "./info.ts";
import {
  SettingsModel,
  SettingsCategory,
  initialSettingsModel,
  isSettingsMessage,
  ChosePdfPageLayout,
  ChoseSettingsCategory,
  LoadUserPrefs,
  OpenedSettings,
  backupControlsView,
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
  showsBook,
  updateUpload,
  uploadView,
  type UploadMessage,
} from "./upload.ts";
import {
  InviteModel,
  OpenedInvite,
  initialInviteModel,
  inviteControlsView,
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
  presencePeopleView,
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
  commandRegistry,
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

// One slice per application: the Mounts inside it own the live book handles.
const reader = makeReaderSlice(browserReaderEnvironment);
const { update: updateReader, view: readerView } = reader;

const FOLDKIT_RUNTIME_ID = "bookclub-foldkit";

const SessionUser = PublicUser;
export type SessionUser = typeof SessionUser.Type;

export const LoadingSession = ts("LoadingSession");
export const AnonymousSession = ts("AnonymousSession");
export const AuthenticatedSession = ts("AuthenticatedSession", { user: SessionUser });
export const Session = Schema.Union([LoadingSession, AnonymousSession, AuthenticatedSession]);

/** Which overlay is up: one tagged value for the whole application. */
export const NoOverlay = ts("NoOverlay");
export const LoginOverlay = ts("LoginOverlay");
export const InfoOverlay = ts("InfoOverlay");
export const SettingsOverlay = ts("SettingsOverlay");
export const PresenceOverlay = ts("PresenceOverlay");
export const UploadOverlay = ts("UploadOverlay");
export const CommandPaletteOverlay = ts("CommandPaletteOverlay");
export const InviteOverlay = ts("InviteOverlay", {
  groupRef: Schema.String,
  sourceId: Schema.optionalKey(Schema.String),
});
export const Overlay = Schema.Union([
  NoOverlay,
  LoginOverlay,
  InfoOverlay,
  SettingsOverlay,
  PresenceOverlay,
  UploadOverlay,
  CommandPaletteOverlay,
  InviteOverlay,
]);

/** Which workspace layout the viewport asks for. The reader and notes sit side
 *  by side on a wide screen and page past each other on a phone. */
export const Viewport = Schema.Literals(["wide", "narrow"]);
export type Viewport = typeof Viewport.Type;

export const MOBILE_VIEWPORT_QUERY = "(max-width: 720px)";

export const currentViewport = (): Viewport =>
  globalThis.matchMedia?.(MOBILE_VIEWPORT_QUERY).matches ? "narrow" : "wide";

/** Several toasts at once, each with its own kind and its own dwell time. */
export const Toast = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["info", "error"]),
  title: Schema.String,
  message: Schema.String,
  durationMs: Schema.Number,
});
export type Toast = typeof Toast.Type;

const DEFAULT_TOAST_MS = 2000;

export const errorToast = (title: string, message: string): Toast => ({
  id: crypto.randomUUID(),
  type: "error",
  title,
  message,
  durationMs: 6000,
});

export const infoToast = (title: string, message: string): Toast => ({
  id: crypto.randomUUID(),
  type: "info",
  title,
  message,
  durationMs: DEFAULT_TOAST_MS,
});

/** Signing in is a two-step form: an email (with an optional password, or a
 *  passkey), then the code that was mailed out if neither shortcut applied. */
export const LoginStep = Schema.Literals(["email", "code", "done"]);

/** "notfound" is the server's authoritative answer, "offline" means it never
 *  answered and this device has no copy of the club to open instead, and
 *  "signedout" means it is waiting to be told who is asking. */
const ClubError = Schema.Literals(["notfound", "offline", "failed", "signedout"]);

export const Model = Schema.Struct({
  route: AppRoute,
  session: Session,
  loginStep: LoginStep,
  loginEmail: Schema.String,
  loginPassword: Schema.String,
  loginCode: Schema.String,
  loginError: Schema.NullOr(Schema.String),
  loginBusy: Schema.Boolean,
  resumeUploadAfterLogin: Schema.Boolean,
  passkeysAvailable: Schema.Boolean,
  groups: Schema.Array(GroupSummary),
  groupsStatus: Schema.Literals(["idle", "loading", "ready", "failed"]),
  newGroupName: Schema.String,
  creatingClub: Schema.Boolean,
  newGroupPending: Schema.Boolean,
  newGroupError: Schema.NullOr(Schema.String),
  currentGroup: Schema.NullOr(GroupSummary),
  membership: Schema.NullOr(Membership),
  members: Schema.Array(RosterEntry),
  /** Why the club on screen could not be opened, when it could not be. Held on
   *  the Model rather than raised as a toast because each answer is a page. */
  clubError: Schema.NullOr(ClubError),
  /** The token an invite link arrived with, held until the club reports whether
   *  this reader is already a member. */
  pendingInvite: Schema.NullOr(Schema.String),
  /** A book named by an incoming deep link. It waits beside an invite token
   *  until the club establishes membership, then overrides local history once. */
  pendingLinkedBook: Schema.NullOr(Schema.String),
  accountPasskeys: Schema.Array(PasskeyInfo),
  hasPassword: Schema.Boolean,
  accountSecurityStatus: Schema.Literals(["idle", "loading", "ready", "failed"]),
  passkeyLabel: Schema.String,
  currentPassword: Schema.String,
  newPassword: Schema.String,
  accountBusy: Schema.Boolean,
  /** A jump waiting on the book it points into. Clicking a note about another
   *  book opens that book, and the anchor can only be applied once it is. */
  pendingJump: Schema.NullOr(PendingJump),
  reader: Schema.NullOr(ReaderWorkspace),
  overlay: Overlay,
  palette: PaletteModel,
  palettePreviousOverlay: Overlay,
  info: InfoModel,
  settings: SettingsModel,
  presence: PresenceModel,
  upload: UploadModel,
  invite: InviteModel,
  renamingClub: Schema.Boolean,
  renameDraft: Schema.String,
  splitShare: Schema.Number,
  splitDragging: Schema.Boolean,
  expandedPane: Schema.NullOr(Schema.Literals(["left", "right"])),
  viewport: Viewport,
  notes: NotesModel,
  toasts: Schema.Array(Toast),
  online: Schema.Boolean,
});
export type Model = typeof Model.Type;

export const LoadedSession = m("LoadedSession", { user: SessionUser });
/** The sign-in check finished and nobody is signed in. Silent on purpose: an
 *  anonymous visitor is an ordinary state, not a failure to report. */
export const NoSession = m("NoSession");
export const SessionExpired = m("SessionExpired");
export const OpenedOverlay = m("OpenedOverlay", { overlay: Overlay });
export const ClosedOverlay = m("ClosedOverlay");
export const StartedRename = m("StartedRename", { value: Schema.String });
export const ChangedRenameDraft = m("ChangedRenameDraft", { value: Schema.String });
export const CommittedRename = m("CommittedRename");
export const CancelledRename = m("CancelledRename");
export const SteppedExpandedPane = m("SteppedExpandedPane", {
  direction: Schema.Literals(["left", "right"]),
});
export const ChoseExpandedPane = m("ChoseExpandedPane", {
  pane: Schema.NullOr(Schema.Literals(["left", "right"])),
});
export const OpenedSettingsCategory = m("OpenedSettingsCategory", { category: SettingsCategory });
export const StartedSplitDrag = m("StartedSplitDrag");
export const MovedSplitDivider = m("MovedSplitDivider", { share: Schema.Number });
export const EndedSplitDrag = m("EndedSplitDrag");
export const DismissedToast = m("DismissedToast", { id: Schema.String });
export const ChangedOnline = m("ChangedOnline", { online: Schema.Boolean });
export const ResizedViewport = m("ResizedViewport", { viewport: Viewport });
export const Navigated = m("Navigated", { route: AppRoute });
// One message per field. A message carrying both would have to read the other
// from the model its handler closed over, and a handler that outlives an edit to
// the other field then writes a stale value back over it.
export const ChangedLoginEmail = m("ChangedLoginEmail", { email: Schema.String });
export const ChangedLoginPassword = m("ChangedLoginPassword", { password: Schema.String });
export const ChangedLoginCode = m("ChangedLoginCode", { code: Schema.String });
export const SubmittedLogin = m("SubmittedLogin");
export const SubmittedLoginCode = m("SubmittedLoginCode");
export const RequestedPasskeyLogin = m("RequestedPasskeyLogin");
export const SentLoginCode = m("SentLoginCode");
export const FailedLogin = m("FailedLogin", { error: Schema.String });
export const DismissedLogin = m("DismissedLogin");
export const LoadedGroups = m("LoadedGroups", {
  userId: Schema.String,
  groups: Schema.Array(GroupSummary),
});
/** The club list could not be refreshed. Whatever is already on screen — the
 *  copy this device cached — stays there. */
export const FailedGroups = m("FailedGroups", { userId: Schema.String });
export const RememberedGroups = m("RememberedGroups");
export const StartedCreatingClub = m("StartedCreatingClub");
export const CancelledCreatingClub = m("CancelledCreatingClub");
export const FailedCreateGroup = m("FailedCreateGroup", { error: Schema.String });
export const JoinedGroup = m("JoinedGroup", { group: GroupSummary });
export const FailedJoin = m("FailedJoin", { groupRef: Schema.String });
export const RequestedUrl = m("RequestedUrl", { href: Schema.String });
export const LeftForExternalUrl = m("LeftForExternalUrl", { href: Schema.String });
export const LeftTheApp = m("LeftTheApp");
export const ChangedNewGroupName = m("ChangedNewGroupName", { name: Schema.String });
export const SubmittedNewGroup = m("SubmittedNewGroup");
export const CreatedGroup = m("CreatedGroup", { group: GroupSummary });
export const RenamedGroup = m("RenamedGroup", { group: GroupSummary });
export const LoadedGroup = m("LoadedGroup", {
  groupRef: Schema.String,
  group: GroupSummary,
  membership: Membership,
  members: Schema.Array(RosterEntry),
});
export const FailedGroup = m("FailedGroup", { groupRef: Schema.String, reason: ClubError });
export const LoadedAccountSecurity = m("LoadedAccountSecurity", {
  userId: Schema.String,
  passkeys: Schema.Array(PasskeyInfo),
  hasPassword: Schema.Boolean,
});
export const FailedAccountSecurity = m("FailedAccountSecurity", { userId: Schema.String });
export const CompletedAccountAction = m("CompletedAccountAction", {
  title: Schema.String,
  message: Schema.String,
});
export const FailedAccountAction = m("FailedAccountAction", { error: Schema.String });
export const ChangedPasskeyLabel = m("ChangedPasskeyLabel", { label: Schema.String });
export const ChangedCurrentPassword = m("ChangedCurrentPassword", { password: Schema.String });
export const ChangedNewPassword = m("ChangedNewPassword", { password: Schema.String });
export const SelectedBook = m("SelectedBook", { sourceId: Schema.String });
export const RequestedBookRename = m("RequestedBookRename", {
  sourceId: Schema.String,
  title: Schema.String,
});
export const RenamedBook = m("RenamedBook", { group: GroupSummary });
export const SavedParsedBookTitle = m("SavedParsedBookTitle", { group: GroupSummary });
export const RestoredSelectedSource = m("RestoredSelectedSource", {
  groupId: Schema.String,
  sourceId: Schema.NullOr(Schema.String),
});
export const RememberedSelectedSource = m("RememberedSelectedSource");
export const SignedOut = m("SignedOut");
export const RequestedSignOut = m("RequestedSignOut");
export const RequestedSetPassword = m("RequestedSetPassword", {
  password: Schema.String,
  currentPassword: Schema.optionalKey(Schema.String),
});
export const RequestedRemovePassword = m("RequestedRemovePassword", {
  currentPassword: Schema.String,
});
export const RequestedRemovePasskey = m("RequestedRemovePasskey", { id: Schema.String });
export const FailedClientCommand = m("FailedClientCommand", { message: Schema.String });
export const CompletedPasskeyRegistration = m("CompletedPasskeyRegistration", {
  error: Schema.NullOr(Schema.String),
});
export const RequestedPasskeyRegistration = m("RequestedPasskeyRegistration", {
  label: Schema.String,
});
export type Message =
  | PaletteMessage
  | typeof ChoseExpandedPane.Type
  | typeof OpenedSettingsCategory.Type
  | typeof LoadedSession.Type
  | typeof NoSession.Type
  | typeof SessionExpired.Type
  | typeof OpenedOverlay.Type
  | typeof ClosedOverlay.Type
  | InfoMessage
  | SettingsMessage
  | PresenceMessage
  | UploadMessage
  | InviteMessage
  | typeof StartedRename.Type
  | typeof ChangedRenameDraft.Type
  | typeof CommittedRename.Type
  | typeof CancelledRename.Type
  | typeof SteppedExpandedPane.Type
  | typeof StartedSplitDrag.Type
  | typeof MovedSplitDivider.Type
  | typeof EndedSplitDrag.Type
  | typeof DismissedToast.Type
  | typeof ChangedOnline.Type
  | typeof ResizedViewport.Type
  | typeof Navigated.Type
  | typeof ChangedLoginEmail.Type
  | typeof ChangedLoginPassword.Type
  | typeof ChangedLoginCode.Type
  | typeof SubmittedLogin.Type
  | typeof SubmittedLoginCode.Type
  | typeof RequestedPasskeyLogin.Type
  | typeof SentLoginCode.Type
  | typeof FailedLogin.Type
  | typeof DismissedLogin.Type
  | typeof LoadedGroups.Type
  | typeof RememberedGroups.Type
  | typeof FailedGroups.Type
  | typeof StartedCreatingClub.Type
  | typeof CancelledCreatingClub.Type
  | typeof FailedCreateGroup.Type
  | typeof JoinedGroup.Type
  | typeof FailedJoin.Type
  | typeof RequestedUrl.Type
  | typeof LeftForExternalUrl.Type
  | typeof LeftTheApp.Type
  | typeof ChangedNewGroupName.Type
  | typeof SubmittedNewGroup.Type
  | typeof CreatedGroup.Type
  | typeof RenamedGroup.Type
  | typeof LoadedGroup.Type
  | typeof FailedGroup.Type
  | typeof LoadedAccountSecurity.Type
  | typeof FailedAccountSecurity.Type
  | typeof CompletedAccountAction.Type
  | typeof FailedAccountAction.Type
  | typeof ChangedPasskeyLabel.Type
  | typeof ChangedCurrentPassword.Type
  | typeof ChangedNewPassword.Type
  | typeof SelectedBook.Type
  | typeof RequestedBookRename.Type
  | typeof RenamedBook.Type
  | typeof SavedParsedBookTitle.Type
  | typeof RestoredSelectedSource.Type
  | typeof RememberedSelectedSource.Type
  | typeof SignedOut.Type
  | typeof RequestedSignOut.Type
  | typeof RequestedSetPassword.Type
  | typeof RequestedRemovePassword.Type
  | typeof RequestedRemovePasskey.Type
  | typeof FailedClientCommand.Type
  | typeof RequestedPasskeyRegistration.Type
  | typeof CompletedPasskeyRegistration.Type
  | ReaderMessage
  | NotesMessage;

const forgetSession = Effect.sync(forgetSessionUser).pipe(
  Effect.andThen(Effect.promise(() => setSessionToken(null))),
);

export const ForgetSession = Command.define("ForgetSession", {
  messages: [LeftTheApp],
  execute: forgetSession.pipe(Effect.as(LeftTheApp())),
});

/**
 * Who is signed in, according to the server. Nothing else in the app asks, so
 * without this the cookie a returning reader still holds is never presented and
 * they are shown the signed-out page.
 *
 * A server that answers is believed, including when it says nobody. Only a
 * server that never answered falls back to the identity this device cached,
 * which is what keeps a reader signed in with no connection.
 */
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
          if (apiFailure(error) === "signedout") {
            forgetSessionUser();
            return NoSession();
          }
          const cached = cachedSessionUser();
          return cached === null ? NoSession() : LoadedSession({ user: cached });
        }),
      ),
    );
  }),
});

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
  messages: [RememberedGroups],
  execute: ({ userId, groups }) =>
    Effect.sync(() => {
      rememberGroups(userId, groups);
      return RememberedGroups();
    }),
});

/** Every API failure carries a code the forms turn into a sentence; a transport
 *  or decode failure has none and reads as the generic apology. Read by field
 *  rather than by tag, so an error body that lost its tag on the way still
 *  names its code wherever the client managed to decode it. */
const apiErrorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "error" in error && typeof error.error === "string"
    ? error.error
    : "unknown";

/** The native app carries its session as a bearer token rather than a cookie, so
 *  a session is only signed in once the token is stored. */
const rememberSession = (session: { user: SessionUser; token?: string }) =>
  Effect.promise(() => setSessionToken(session.token ?? null)).pipe(
    Effect.tap(() => Effect.sync(() => rememberSessionUser(session.user))),
    Effect.as(LoadedSession({ user: session.user })),
  );

/** Every way of signing in ends in a session or in the code the form explains. */
const orFailedLogin = <A, E, R>(signingIn: Effect.Effect<A, E, R>) =>
  signingIn.pipe(
    Effect.catch((error) => Effect.succeed(FailedLogin({ error: apiErrorCode(error) }))),
  );

export const PasswordLogin = Command.define("PasswordLogin", {
  args: { email: Schema.String, password: Schema.String },
  messages: [LoadedSession, FailedLogin],
  execute: ({ email, password }) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.auth.passwordLogin({ payload: { email, password } })),
      Effect.flatMap(({ body }) => rememberSession(body)),
      orFailedLogin,
    ),
});

/** The email step when no password was typed. A dev worker signs the reader in
 *  outright; a real one mails a code and answers with no content. */
export const StartLogin = Command.define("StartLogin", {
  args: { email: Schema.String },
  messages: [LoadedSession, SentLoginCode, FailedLogin],
  execute: ({ email }) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.auth.start({ payload: { email } })),
      Effect.flatMap(
        (result): Effect.Effect<typeof LoadedSession.Type | typeof SentLoginCode.Type> =>
          result === undefined ? Effect.succeed(SentLoginCode()) : rememberSession(result.body),
      ),
      orFailedLogin,
    ),
});

export const VerifyLoginCode = Command.define("VerifyLoginCode", {
  args: { email: Schema.String, code: Schema.String },
  messages: [LoadedSession, FailedLogin],
  execute: ({ email, code }) =>
    bookclubClient.pipe(
      Effect.flatMap((client) => client.auth.verify({ payload: { email, code } })),
      Effect.flatMap(({ body }) => rememberSession(body)),
      orFailedLogin,
    ),
});

/** The passkey ceremony brackets the browser's authenticator prompt between two
 *  contract calls; a dismissed prompt fails the same way a refused call does. */
export const PasskeyLogin = Command.define("PasskeyLogin", {
  args: { email: Schema.String },
  messages: [LoadedSession, FailedLogin],
  execute: ({ email }) => passkeyLogin(email).pipe(Effect.flatMap(rememberSession), orFailedLogin),
});

/** Account settings speak their own small set of codes. */
const ACCOUNT_MESSAGES = new Map([
  ["weak_password", "Password must be at least 8 characters."],
  ["bad_current", "Current password is incorrect."],
  ["passkey_cancelled", "Passkey setup was cancelled."],
  ["verification_failed", "Couldn't register that passkey. Try again."],
  ["challenge_expired", "That took too long. Try again."],
  ["unauthenticated", "Please sign in again."],
]);

const accountErrorMessage = (error: string): string =>
  ACCOUNT_MESSAGES.get(error) ?? "Something went wrong. Try again.";

/** Which book a club opens on is a per-device choice kept in local storage;
 *  reading and writing it is a side effect either way. */
const selectedSourceKey = (groupId: string): string => `bookclub.selectedSource.${groupId}`;

export const RenameBook = Command.define("RenameBook", {
  args: { groupRef: Schema.String, sourceId: Schema.String, title: Schema.String },
  messages: [RenamedBook, FailedClientCommand],
  execute: ({ groupRef, sourceId, title }) =>
    requestApi(
      (client) => client.groups.renameBook({ params: { groupRef }, payload: { sourceId, title } }),
      ({ group }) => RenamedBook({ group }),
      () => FailedClientCommand({ message: "Couldn't rename that book." }),
    ),
});

/** Best effort: the parsed title already shows on this device. */
export const SaveParsedBookTitle = Command.define("SaveParsedBookTitle", {
  args: { groupRef: Schema.String, sourceId: Schema.String, title: Schema.String },
  messages: [SavedParsedBookTitle, CompletedReaderAction],
  execute: ({ groupRef, sourceId, title }) =>
    requestApi(
      (client) =>
        client.groups.resolveBookTitle({ params: { groupRef }, payload: { sourceId, title } }),
      ({ group }) => SavedParsedBookTitle({ group }),
      () => CompletedReaderAction(),
    ),
});

export const RestoreSelectedSource = Command.define("RestoreSelectedSource", {
  args: { groupId: Schema.String },
  messages: [RestoredSelectedSource],
  execute: ({ groupId }) =>
    Effect.sync(() =>
      RestoredSelectedSource({ groupId, sourceId: readLocalText(selectedSourceKey(groupId)) }),
    ),
});

export const RememberSelectedSource = Command.define("RememberSelectedSource", {
  args: { groupId: Schema.String, sourceId: Schema.NullOr(Schema.String) },
  messages: [RememberedSelectedSource],
  execute: ({ groupId, sourceId }) =>
    Effect.sync(() => {
      if (sourceId === null) removeLocal(selectedSourceKey(groupId));
      else writeLocalText(selectedSourceKey(groupId), sourceId);
      return RememberedSelectedSource();
    }),
});

/** Navigation the reader did not click: landing on a club just created, or on
 *  the clubs card after signing out. The Model and the address bar move
 *  together or the back button lies. */
export const PushUrl = Command.define("PushUrl", {
  args: { href: Schema.String },
  messages: [LeftTheApp],
  execute: ({ href }) => Navigation.pushUrl(href).pipe(Effect.as(LeftTheApp())),
});

/** The same, without a history entry: used to drop a spent `?invite=` token so
 *  the back button cannot re-offer it. */
export const ReplaceUrl = Command.define("ReplaceUrl", {
  args: { href: Schema.String },
  messages: [LeftTheApp],
  execute: ({ href }) => Navigation.replaceUrl(href).pipe(Effect.as(LeftTheApp())),
});

/** A link that leaves the app is a full page load, which only the runtime can
 *  perform — an `update` cannot touch the browser itself. */
export const LoadExternalUrl = Command.define("LoadExternalUrl", {
  args: { href: Schema.String },
  // The page is being replaced, so this arrives only if the browser refused the
  // navigation; a Command has to name a Message either way.
  messages: [LeftTheApp],
  execute: ({ href }) => Navigation.load(href).pipe(Effect.as(LeftTheApp())),
});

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

/**
 * A club, from the server when it answers and from this device's copy when it
 * does not. The cache key comes from the cached identity rather than the Model
 * because a cold start on a club URL loads the club and the session at once —
 * the identity that can be relied on here is the one already written down.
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
        return LoadedGroup({ groupRef, group, membership, members });
      },
      (error) => {
        const failure = apiFailure(error);
        if (failure === "notfound" || failure === "signedout")
          return FailedGroup({ groupRef, reason: failure });
        const user = cachedSessionUser();
        const view = user === null ? null : cachedGroupView(user.id, groupRef);
        return view === null
          ? FailedGroup({ groupRef, reason: failure === "unreachable" ? "offline" : "failed" })
          : LoadedGroup({ groupRef, ...view });
      },
    ),
});

export const LoadAccountSecurity = Command.define("LoadAccountSecurity", {
  args: { userId: Schema.String },
  messages: [LoadedAccountSecurity, FailedAccountSecurity],
  execute: ({ userId }) =>
    requestApi(
      (client) => client.auth.passkeys({}),
      ({ passkeys, hasPassword }) => LoadedAccountSecurity({ userId, passkeys, hasPassword }),
      () => FailedAccountSecurity({ userId }),
    ),
});

/** Every account change reports the same two ways: a toast that says what now
 *  holds, or the code the account page turns into a sentence. */
const changeAccount = <A, E, R>(
  call: (client: Effect.Success<typeof bookclubClient>) => Effect.Effect<A, E, R>,
  title: string,
  message: string,
) =>
  requestApi(
    call,
    () => CompletedAccountAction({ title, message }),
    (error) => FailedAccountAction({ error: apiErrorCode(error) }),
  );

export const SetAccountPassword = Command.define("SetAccountPassword", {
  args: { password: Schema.String, currentPassword: Schema.optionalKey(Schema.String) },
  messages: [CompletedAccountAction, FailedAccountAction],
  execute: ({ password, currentPassword }) =>
    changeAccount(
      (client) =>
        client.auth.setPassword({
          payload: currentPassword === undefined ? { password } : { password, currentPassword },
        }),
      "Password saved",
      "You can now sign in with your password.",
    ),
});

export const RemoveAccountPassword = Command.define("RemoveAccountPassword", {
  args: { currentPassword: Schema.String },
  messages: [CompletedAccountAction, FailedAccountAction],
  execute: ({ currentPassword }) =>
    changeAccount(
      (client) => client.auth.removePassword({ payload: { currentPassword } }),
      "Password removed",
      "You'll sign in with a code or passkey.",
    ),
});

export const RemoveAccountPasskey = Command.define("RemoveAccountPasskey", {
  args: { id: Schema.String },
  messages: [CompletedAccountAction, FailedAccountAction],
  execute: ({ id }) =>
    changeAccount(
      (client) => client.auth.removePasskey({ params: { id } }),
      "Passkey",
      "That passkey is gone.",
    ),
});

const requestSignOut = bookclubClient.pipe(Effect.flatMap((client) => client.auth.signout({})));

export const SignOut = Command.define("SignOut", {
  messages: [SignedOut, FailedClientCommand],
  // The native app is signed in for as long as it holds its token, so dropping
  // that signs it out whether or not the server hears of it. On the web only the
  // server can clear the cookie.
  execute: isNative
    ? forgetSession.pipe(Effect.andThen(Effect.ignore(requestSignOut)), Effect.as(SignedOut()))
    : requestSignOut.pipe(
        Effect.andThen(forgetSession),
        Effect.as(SignedOut()),
        Effect.catch(() =>
          Effect.succeed(FailedClientCommand({ message: "Couldn't sign out. Try again." })),
        ),
      ),
});

export const RenameGroup = Command.define("RenameGroup", {
  args: { groupRef: Schema.String, title: Schema.String },
  messages: [RenamedGroup, FailedClientCommand],
  execute: ({ groupRef, title }) =>
    requestApi(
      (client) => client.groups.rename({ params: { groupRef }, payload: { title } }),
      ({ group }) => RenamedGroup({ group }),
      () => FailedClientCommand({ message: "Couldn't rename the club." }),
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

export const DismissToastLater = Command.define("DismissToastLater", {
  args: { id: Schema.String, durationMs: Schema.Number },
  messages: [DismissedToast],
  execute: ({ id, durationMs }) =>
    Effect.sleep(Duration.millis(durationMs)).pipe(Effect.as(DismissedToast({ id }))),
});

/** A sign-in that vanishes instantly reads as a failure, so the success note
 *  stays up for a beat before the modal goes away. */
export const CloseLoginAfterSuccess = Command.define("CloseLoginAfterSuccess", {
  messages: [DismissedLogin],
  execute: Effect.sleep("1200 millis").pipe(Effect.as(DismissedLogin())),
});

export const RegisterPasskey = Command.define("RegisterPasskey", {
  args: { label: Schema.String },
  messages: [CompletedPasskeyRegistration],
  execute: ({ label }) =>
    registerPasskey(label).pipe(
      Effect.as(CompletedPasskeyRegistration({ error: null })),
      Effect.catch((error) =>
        Effect.succeed(CompletedPasskeyRegistration({ error: apiErrorCode(error) })),
      ),
    ),
});

/**
 * Reader and notes, laid out the way the viewport asks for: side by side on a
 * wide screen, and as two pages of a swipeable track on a phone, where the
 * reader's `pane` decides which one is showing. Desktop dragging always leaves
 * enough of both panes to keep each usable.
 */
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
const bookInvite = (groupRef: string, sourceId: string | undefined) =>
  sourceId === undefined ? { groupRef } : { groupRef, sourceId };

const viewerOf = ({ session }: Model): SessionUser | null =>
  session._tag === "AuthenticatedSession" ? session.user : null;

const applicationUserCommands = (model: Model): readonly UserCommand<Message>[] => {
  const signedIn = viewerOf(model) !== null;
  const commands: UserCommand<Message>[] = [
    {
      id: "app.settings",
      title: "Settings",
      category: "Application",
      keywords: ["preferences"],
      message: OpenedOverlay({ overlay: SettingsOverlay() }),
    },
    {
      id: "app.info",
      title: "About & release log",
      category: "Application",
      message: OpenedOverlay({ overlay: InfoOverlay() }),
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
          message: OpenedOverlay({ overlay: LoginOverlay() }),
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
      message: OpenedSettingsCategory({ category: "general" }),
    },
    {
      id: "club.profile",
      title: "Your club profile",
      category: "Club",
      keywords: ["display name", "avatar", "user settings"],
      message: OpenedSettingsCategory({ category: "user" }),
    },
    {
      id: "club.people",
      title: "People & books",
      category: "Club",
      keywords: ["members", "manage books", "roster"],
      message: OpenedOverlay({ overlay: PresenceOverlay() }),
    },
  );
  if (signedIn && can(model, GroupAction.UploadBook))
    commands.push({
      id: "club.upload",
      title: "Upload book",
      category: "Club",
      keywords: ["add book", "pdf", "epub"],
      message: OpenedOverlay({ overlay: UploadOverlay() }),
    });
  if (signedIn && can(model, GroupAction.InviteMember))
    commands.push({
      id: "club.invite",
      title: "Invite people",
      category: "Club",
      keywords: ["invite link", "share"],
      message: OpenedOverlay({
        overlay: InviteOverlay(bookInvite(groupUrlName(group), model.reader?.sourceId)),
      }),
    });
  if (can(model, GroupAction.RenameClub))
    commands.push({
      id: "club.rename",
      title: "Rename club",
      category: "Club",
      message: StartedRename({ value: group.displayName }),
    });
  if (model.reader !== null) {
    const singlePage = model.settings.prefs.reader.pdfPageLayout === "single";
    commands.push(
      {
        id: "reader.settings",
        title: "Reader settings",
        category: "Reader",
        message: OpenedSettingsCategory({ category: "reader" }),
      },
      {
        id: "reader.layout",
        title: singlePage ? "Double page layout" : "Single page layout",
        category: "Reader",
        keywords: ["double page", "single page", "spread", "two pages", "layout"],
        binding: { key: "d", modifier: "none" },
        message: ChosePdfPageLayout({ value: singlePage ? "auto" : "single" }),
      },
    );
    if (model.viewport === "wide")
      commands.push(
        {
          id: "workspace.step-left",
          title: "Expand notes pane",
          category: "Workspace",
          binding: { key: "ArrowLeft", modifier: "shift", whileTyping: true },
          message: SteppedExpandedPane({ direction: "left" }),
        },
        {
          id: "workspace.step-right",
          title: "Expand reader pane",
          category: "Workspace",
          binding: { key: "ArrowRight", modifier: "shift", whileTyping: true },
          message: SteppedExpandedPane({ direction: "right" }),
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

export const discoverUserCommands = commandRegistry<Model, Message>(
  applicationUserCommands,
  bookUserCommands,
  (model) =>
    model.reader === null
      ? []
      : readerUserCommands(model.reader, can(model, GroupAction.CreateNote)),
  (model) => settingsUserCommands(model.settings),
  (model) =>
    model.reader === null || model.membership?.isMember !== true
      ? []
      : notesUserCommands(model.notes),
);

const paletteCommands = (model: Model): readonly UserCommand<Message>[] =>
  rankCommands(discoverUserCommands(model), model.palette.query, model.palette.history);

/** Every way into or out of the sign-in modal leaves the form as it was found. */
const blankLogin = {
  resumeUploadAfterLogin: false,
  loginStep: "email",
  loginEmail: "",
  loginPassword: "",
  loginCode: "",
  loginError: null,
  loginBusy: false,
} as const;

/** What the account page knows about nobody. */
const noAccountSecurity = {
  accountPasskeys: [],
  hasPassword: false,
  accountSecurityStatus: "idle",
} as const;

/**
 * The first paint of whatever URL the browser opened on. Asking who is signed
 * in is part of starting up: the session cookie is only worth anything if
 * something presents it.
 */
export const initFromUrl = (url: Url.Url): Next => {
  const [model] = init();
  const [routed, commands] = navigateTo(model, routeOf(url));
  return [routed, [LoadSession(), ...commands]];
};

export const init = (): readonly [Model, []] => [
  {
    route: Home(),
    session: LoadingSession(),
    ...blankLogin,
    passkeysAvailable: passkeysSupported(),
    groups: [],
    groupsStatus: "idle",
    newGroupName: "",
    creatingClub: false,
    newGroupPending: false,
    newGroupError: null,
    currentGroup: null,
    membership: null,
    members: [],
    clubError: null,
    pendingInvite: null,
    pendingLinkedBook: null,
    ...noAccountSecurity,
    passkeyLabel: "",
    currentPassword: "",
    newPassword: "",
    accountBusy: false,
    pendingJump: null,
    reader: null,
    overlay: NoOverlay(),
    palette: initialPaletteModel(),
    palettePreviousOverlay: NoOverlay(),
    info: initialInfoModel(),
    settings: initialSettingsModel(),
    presence: initialPresenceModel(),
    upload: initialUploadModel(),
    invite: initialInviteModel(),
    renamingClub: false,
    renameDraft: "",
    splitShare: DESKTOP_READER_SHARE,
    splitDragging: false,
    expandedPane: null,
    notes: initialNotesModel(),
    viewport: currentViewport(),
    toasts: [],
    online: globalThis.navigator?.onLine ?? true,
  },
  [],
];

/** A toast is raised and its own dismissal is scheduled in one move, so nothing
 *  can put one on screen and forget to take it off again. */
const withToast = (model: Model, toast: Toast): Next => [
  { ...model, toasts: [toast, ...model.toasts] },
  [DismissToastLater({ id: toast.id, durationMs: toast.durationMs })],
];

const withError = (model: Model, title: string, message: string): Next =>
  withToast(model, errorToast(title, message));

type Next = Update.Return<Model, Message, NoteAgentService>;
type Step = Update.Step<Model, Message, NoteAgentService>;

const combine = (model: Model, steps: readonly Step[]): Next => Update.combine(model, steps);

const run =
  (...commands: Next[1]): Step =>
  (model) => [model, commands];

const submitLogin = (model: Model, attempt: Next[1][number]): Next => [
  { ...model, loginBusy: true, loginError: null },
  [attempt],
];

/** Answers that name a reader are only believed while that reader is signed in;
 *  anything else arrived after a sign-out or an account switch. */
const isCurrentUser = (model: Model, userId: string): boolean => viewerOf(model)?.id === userId;

/** The account page never shows sign-in methods it has not just read, so every
 *  change to them, and every visit, reads them again. */
const reloadAccountSecurity: Step = (model) => {
  const viewer = viewerOf(model);
  return viewer === null
    ? [model, []]
    : [
        { ...model, accountSecurityStatus: "loading" },
        [LoadAccountSecurity({ userId: viewer.id })],
      ];
};

/** One account change at a time, and none against sign-in methods that are
 *  still loading: acting on a stale list could remove the wrong one. */
const startAccountAction = (model: Model, command: Next[1][number]): Next =>
  model.accountBusy || model.accountSecurityStatus !== "ready"
    ? [model, []]
    : [{ ...model, accountBusy: true }, [command]];

const sameHighlights = (a: readonly { id: string }[], b: readonly { id: string }[]): boolean =>
  a.length === b.length && a.every((left, index) => left.id === b[index]?.id);

/** Passes a Message to the open book, if there is one. */
const tellReader = (model: Model, message: ReaderMessage): Next => {
  if (model.reader === null) return [model, []];
  const [told, commands] = updateReader(model.reader, message);
  return [{ ...model, reader: told }, commands];
};

/**
 * Notes own the highlights; the reader paints them. Feeding the reader slice
 * the desired set as a Message keeps the painting Command on the reader's side
 * of the seam instead of teaching the notes slice about the renderer.
 */
const updateNotesSlice = (model: Model, message: NotesMessage): Next => {
  const [notes, commands] = updateNotes(model.notes, message);
  return combine({ ...model, notes }, [
    run(...commands),
    // A rejected operation is a toast rather than a line in the panel, so the
    // note list never carries an error of its own.
    (current) =>
      message._tag === "RejectedNoteOperations"
        ? withError(
            current,
            "Some changes couldn't sync",
            "A note you changed was edited or removed by someone else. Notes marked unsynced are only on this device.",
          )
        : [current, []],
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

/**
 * The reader keeps a reading place only for a signed-in member of a loaded
 * club, and both facts can land after the book is already open. Reconciling
 * after every Message is what lets the reader stay a slice that is told who is
 * reading rather than one that reaches into the session.
 */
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

/**
 * Page layout and smart arrows are stored preferences, and a book can open
 * before they load or stay open while they change. Reconciling after every
 * Message is what keeps the reader showing what the preferences say, however
 * either side changed.
 */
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
 *  the club reads them from is the host's. Patching the viewer's own entry keeps
 *  both from snapping back until the club is next loaded. */
const withViewerProfile = (model: Model, message: SettingsMessage): Model => {
  if (model.session._tag !== "AuthenticatedSession") return model;
  const viewerId = model.session.user.id;
  const patch =
    message._tag === "SavedClubProfile"
      ? { name: message.profile.displayName }
      : message._tag === "UploadedAvatar"
        ? { avatarImageId: message.imageId }
        : null;
  return patch === null
    ? model
    : {
        ...model,
        members: model.members.map((member) =>
          member.id === viewerId ? { ...member, ...patch } : member,
        ),
      };
};

/**
 * Settings publishes a notice rather than raising a toast itself, so every toast
 * in the application is raised in one place. Raising it takes it off.
 */
const updateSettingsSlice = (model: Model, message: SettingsMessage): Next => {
  const [{ notice, ...settings }, commands] = updateSettings(model.settings, message);
  const { appearance } = settings.prefs;
  return combine(
    withViewerProfile({ ...model, settings: { ...settings, notice: null } }, message),
    [
      run(...commands),
      // `updateSettings` only ever replaces `appearance` when it actually changes,
      // so identity is enough to tell — neither renderer's content sits behind
      // the app's `:root` custom properties, so a change has to be told directly
      // to whichever one is open (a PDF re-renders its page; an EPUB restyles its
      // iframe in place).
      (current) => [
        current,
        appearance === model.settings.prefs.appearance || current.reader === null
          ? []
          : [
              ApplyReaderColors({
                tokens: resolveThemeTokens(appearance),
                kind: current.reader.kind,
              }),
            ],
      ],
      (current) =>
        notice === null
          ? [current, []]
          : withToast(
              current,
              (notice.tone === "error" ? errorToast : infoToast)(notice.title, notice.body),
            ),
    ],
  );
};

/** A finished upload re-reads its club, which is what opens the reader on the
 *  book. The modal closes only if it still shows that book. */
const updateUploadSlice = (model: Model, message: UploadMessage): Next => {
  const [upload, commands] = updateUpload(model.upload, message);
  const withUpload = { ...model, upload };
  if (message._tag === "FailedBookUpload") {
    return withError(withUpload, "Upload failed", message.message);
  }
  if (message._tag !== "UploadedBook") return [withUpload, commands];
  const group = routeShowsClub(model, publicIdFromGroupUrl(message.groupRef))
    ? model.currentGroup
    : null;
  const finishedOnScreen =
    model.overlay._tag === "UploadOverlay" && showsBook(model.upload, message.token);
  return [
    finishedOnScreen ? { ...withUpload, overlay: NoOverlay() } : withUpload,
    group === null
      ? commands
      : [
          ...commands,
          RememberSelectedSource({ groupId: group.groupId, sourceId: message.sourceId }),
          LoadGroup({ groupRef: groupUrlName(group) }),
        ],
  ];
};

/** Presence owns the club's roster, its books and its images, so what it
 *  changes is the host's own club state rather than a copy of it. */
const updatePresenceSlice = (model: Model, message: PresenceMessage): Next => {
  const [presence, commands] = updatePresence(model.presence, message);
  const withPresence = { ...model, presence };
  switch (message._tag) {
    case "DeletedBook": {
      if (!routeShowsClub(model, message.group.publicId)) return [withPresence, commands];
      const updated = { ...withPresence, currentGroup: message.group, overlay: NoOverlay() };
      if (model.reader === null || message.group.sources.includes(model.reader.sourceId)) {
        return [updated, commands];
      }
      // The open book is gone, so the club falls back to its first remaining one.
      const next = message.group.sources[0];
      return combine(updated, [
        run(...commands),
        (current) =>
          next === undefined || message.group.sourceMeta[next] === undefined
            ? [
                { ...current, reader: null },
                [RememberSelectedSource({ groupId: message.group.groupId, sourceId: null })],
              ]
            : openBook(current, message.group, next),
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
    case "FailedRoleChange":
      return withError(withPresence, "Role change failed", "Couldn't change that member's role.");
    case "FailedBookMetadata":
      return withError(withPresence, "Save failed", "Couldn't save that author.");
    case "FailedBookDelete":
      return withError(withPresence, "Delete failed", "Couldn't delete that book.");
    case "FailedBookDownload":
      return withError(withPresence, "Download failed", "Couldn't download that book.");
    default:
      return [withPresence, commands];
  }
};

const updateInviteSlice = (model: Model, message: InviteMessage): Next => {
  const [invite, commands] = updateInvite(model.invite, message);
  const withInvite = { ...model, invite };
  switch (message._tag) {
    case "SentInvite":
      return withToast(withInvite, infoToast("Invite sent", `Invited ${message.email}.`));
    case "FailedInvite":
      return withError(withInvite, "Invite failed", "Couldn't send that invite.");
    case "FailedInviteLinkRotation":
      return withError(withInvite, "Failed", "Couldn't regenerate the link.");
    case "FailedInviteLinkCopy":
      return withError(withInvite, "Copy failed", "Couldn't copy the link.");
    default:
      return [withInvite, commands];
  }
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

const updateSlices = (model: Model, message: Message): Next => {
  switch (message._tag) {
    case "ToggledCommandPalette":
      return model.overlay._tag === "CommandPaletteOverlay"
        ? [
            {
              ...model,
              overlay: model.palettePreviousOverlay,
              palettePreviousOverlay: NoOverlay(),
            },
            [],
          ]
        : [
            {
              ...model,
              overlay: CommandPaletteOverlay(),
              palettePreviousOverlay: model.overlay,
              palette: { ...model.palette, query: "", selected: 0 },
              groupsStatus:
                model.session._tag === "AuthenticatedSession" ? "loading" : model.groupsStatus,
            },
            model.session._tag === "AuthenticatedSession" && model.groupsStatus !== "loading"
              ? [LoadGroups({ userId: model.session.user.id })]
              : [],
          ];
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
      const command = discoverUserCommands(model).find(({ id }) => id === message.id);
      if (command === undefined) return [model, []];
      const history = rememberCommand(model.palette.history, command.id);
      const [next, effects] = updateSlices(
        {
          ...model,
          overlay: model.overlay._tag === "CommandPaletteOverlay" ? NoOverlay() : model.overlay,
          palettePreviousOverlay: NoOverlay(),
          palette: { ...model.palette, history },
        },
        command.message,
      );
      return [next, [...effects, PersistCommandHistory({ history })]];
    }
    case "CompletedPaletteAction":
    case "RememberedSelectedSource":
    case "RememberedGroups":
    case "LeftTheApp":
      return [model, []];
    case "ChoseExpandedPane":
      return [{ ...model, expandedPane: message.pane }, []];
    case "OpenedSettingsCategory":
      return combine(model, [
        (current) => updateSlices(current, OpenedOverlay({ overlay: SettingsOverlay() })),
        (current) =>
          updateSettingsSlice(current, ChoseSettingsCategory({ category: message.category })),
      ]);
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
  if (isInfoMessage(message)) {
    const [info, commands] = updateInfo(model.info, message);
    return [{ ...model, info }, commands];
  }
  if (isSettingsMessage(message)) return updateSettingsSlice(model, message);
  if (isPresenceMessage(message)) return updatePresenceSlice(model, message);
  if (isUploadMessage(message)) return updateUploadSlice(model, message);
  if (isInviteMessage(message)) return updateInviteSlice(model, message);
  switch (message._tag) {
    case "LoadedSession": {
      const signingIn = model.overlay._tag === "LoginOverlay";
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
      return [
        {
          ...model,
          session: AuthenticatedSession({ user: message.user }),
          membership: clubToRefresh === null ? model.membership : null,
          members: clubToRefresh === null ? model.members : [],
          clubError: clubToRefresh === null ? model.clubError : null,
          // The clubs this device already knows about paint now rather than
          // when the network answers, and remain the answer if it never does.
          groups:
            sameReader && model.groups.length > 0 ? model.groups : cachedGroups(message.user.id),
          groupsStatus: "loading",
          ...(sameReader ? undefined : noAccountSecurity),
          // The login modal stays up long enough to say it worked; the page
          // behind it was already where the reader wanted to be.
          ...blankLogin,
          loginStep: signingIn ? "done" : "email",
          resumeUploadAfterLogin: model.resumeUploadAfterLogin,
        },
        [
          LoadGroups({ userId: message.user.id }),
          ...(clubToRefresh === null ? [] : [LoadGroup({ groupRef: clubToRefresh })]),
          LoadUserPrefs({ revision: model.settings.prefsRevision }),
          ...(signingIn ? [CloseLoginAfterSuccess()] : []),
        ],
      ];
    }
    case "SessionExpired": {
      if (model.session._tag !== "AuthenticatedSession") return [model, []];
      const [anonymous] = update(model, NoSession());
      const [prompted, commands] = withError(
        {
          ...anonymous,
          overlay: LoginOverlay(),
          ...blankLogin,
          resumeUploadAfterLogin: model.overlay._tag === "UploadOverlay",
        },
        "Session expired",
        "Please sign in again. Your session is no longer valid.",
      );
      return [prompted, [ForgetSession(), ...commands]];
    }
    case "NoSession":
      // Nobody is signed in, so nobody's clubs belong on screen — a session
      // that expired must not leave the last reader's list behind.
      return [
        {
          ...model,
          session: AnonymousSession(),
          groups: [],
          groupsStatus: "idle",
          ...noAccountSecurity,
        },
        [],
      ];
    case "DismissedToast":
      return [{ ...model, toasts: model.toasts.filter((toast) => toast.id !== message.id) }, []];
    case "OpenedOverlay": {
      // A reopened modal starts over rather than showing whatever the last one
      // left behind.
      const opened =
        message.overlay._tag === "LoginOverlay"
          ? { ...model, overlay: message.overlay, ...blankLogin }
          : { ...model, overlay: message.overlay };
      switch (message.overlay._tag) {
        case "SettingsOverlay":
          return combine(opened, [
            reloadAccountSecurity,
            (current) => updateSettingsSlice(current, OpenedSettings()),
          ]);
        case "InviteOverlay":
          return updateInviteSlice(
            opened,
            OpenedInvite(bookInvite(message.overlay.groupRef, message.overlay.sourceId)),
          );
        case "UploadOverlay":
          return [{ ...opened, upload: initialUploadModel() }, []];
        case "PresenceOverlay": {
          const group = model.currentGroup;
          if (group === null) return [opened, []];
          // The people page nests the roster inside the invite controls, so both
          // are told the modal opened.
          const groupRef = groupUrlName(group);
          return combine(opened, [
            (current) => updatePresenceSlice(current, OpenedPresence({ groupRef })),
            (current) =>
              updateInviteSlice(
                current,
                OpenedInvite(bookInvite(groupRef, model.reader?.sourceId)),
              ),
          ]);
        }
        default:
          return [opened, []];
      }
    }
    case "ClosedOverlay":
      return [
        {
          ...model,
          overlay:
            model.overlay._tag === "CommandPaletteOverlay"
              ? model.palettePreviousOverlay
              : NoOverlay(),
          palettePreviousOverlay: NoOverlay(),
        },
        [],
      ];
    case "StartedRename":
      return [{ ...model, renamingClub: true, renameDraft: message.value }, []];
    case "ChangedRenameDraft":
      return [{ ...model, renameDraft: message.value }, []];
    case "CancelledRename":
      return [{ ...model, renamingClub: false, renameDraft: "" }, []];
    case "CommittedRename": {
      // An empty or unchanged name is not a rename; the field just closes.
      const title = model.renameDraft.trim();
      const unchanged = model.currentGroup === null || title === model.currentGroup.displayName;
      return [
        { ...model, renamingClub: false, renameDraft: "" },
        title === "" || unchanged || model.currentGroup === null
          ? []
          : [RenameGroup({ groupRef: groupUrlName(model.currentGroup), title })],
      ];
    }
    case "SteppedExpandedPane":
      return [
        { ...model, expandedPane: stepExpandedPane(model.expandedPane, message.direction) },
        [],
      ];
    case "StartedSplitDrag":
      return [{ ...model, splitDragging: true }, []];
    case "MovedSplitDivider":
      return [
        {
          ...model,
          splitShare: Math.min(MAX_SPLIT_SHARE, Math.max(MIN_SPLIT_SHARE, message.share)),
        },
        [],
      ];
    case "EndedSplitDrag":
      return [
        {
          ...model,
          splitDragging: false,
          // Keyboard expansion remains available, but a pointer drag never
          // turns a resize into the surprising disappearance of either pane.
          expandedPane: null,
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
    case "ChangedLoginEmail":
      return [{ ...model, loginEmail: message.email }, []];
    case "ChangedLoginPassword":
      return [{ ...model, loginPassword: message.password }, []];
    case "ChangedLoginCode":
      return [{ ...model, loginCode: message.code }, []];
    case "SubmittedLogin":
      // A typed password is the shortcut; without one the server mails a code.
      // A wrong password does not lock anyone out — clearing it asks for a code.
      return submitLogin(
        model,
        model.loginPassword === ""
          ? StartLogin({ email: model.loginEmail })
          : PasswordLogin({ email: model.loginEmail, password: model.loginPassword }),
      );
    case "SubmittedLoginCode":
      return submitLogin(
        model,
        VerifyLoginCode({ email: model.loginEmail, code: model.loginCode }),
      );
    case "RequestedPasskeyLogin":
      return submitLogin(model, PasskeyLogin({ email: model.loginEmail }));
    case "SentLoginCode":
      return [{ ...model, loginStep: "code", loginBusy: false }, []];
    case "FailedLogin":
      return [{ ...model, loginBusy: false, loginError: loginErrorMessage(message.error) }, []];
    case "DismissedLogin": {
      const next =
        model.loginStep === "done" && model.resumeUploadAfterLogin ? UploadOverlay() : NoOverlay();
      // The success note's timer can run out after the reader has moved on to
      // another overlay, which is not this message's to close.
      return [
        {
          ...model,
          overlay:
            model.overlay._tag === "LoginOverlay" || model.overlay._tag === "NoOverlay"
              ? next
              : model.overlay,
          palettePreviousOverlay:
            model.palettePreviousOverlay._tag === "LoginOverlay"
              ? next
              : model.palettePreviousOverlay,
          ...blankLogin,
        },
        [],
      ];
    }
    case "LoadedGroups":
      return isCurrentUser(model, message.userId)
        ? [{ ...model, groups: message.groups, groupsStatus: "ready" }, []]
        : [model, []];
    case "FailedGroups": {
      if (!isCurrentUser(model, message.userId)) return [model, []];
      const failed = { ...model, groupsStatus: "failed" as const };
      // The cached list is already on screen and is the best answer available,
      // so a refusal is only worth saying when there is nothing behind it.
      return model.groups.length > 0
        ? [failed, []]
        : withError(
            failed,
            "Couldn't load your clubs",
            model.online
              ? "The server had a problem. Try again later."
              : "You appear to be offline. Try again later.",
          );
    }
    case "ChangedNewGroupName":
      return [{ ...model, newGroupName: message.name }, []];
    case "StartedCreatingClub":
      return [
        { ...model, creatingClub: true, newGroupError: null },
        model.route._tag === "Home" ? [] : [PushUrl({ href: hrefFor(Home()) })],
      ];
    case "CancelledCreatingClub":
      return [{ ...model, creatingClub: false, newGroupName: "", newGroupError: null }, []];
    case "SubmittedNewGroup":
      return model.newGroupPending
        ? [model, []]
        : [{ ...model, newGroupPending: true }, [CreateGroup({ displayName: model.newGroupName })]];
    case "FailedCreateGroup": {
      const sentence = clubNameErrorMessage(message.error);
      return withError(
        { ...model, newGroupPending: false, newGroupError: sentence },
        "Invalid club name",
        sentence,
      );
    }
    case "CreatedGroup":
      return [
        {
          ...model,
          groups: [
            ...model.groups.filter((group) => group.groupId !== message.group.groupId),
            message.group,
          ],
          newGroupName: "",
          creatingClub: false,
          newGroupPending: false,
          newGroupError: null,
          ...outsideClubs,
          currentGroup: message.group,
        },
        [PushUrl({ href: clubHref(message.group) })],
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
        [ReplaceUrl({ href: clubHref(message.group) })],
      ];
    }
    case "JoinedGroup":
      // The token is spent; leaving it in the address bar would let the back
      // button and a copied link try to redeem it again. Dropping it is a URL
      // change, so the club reloads through the same path every arrival takes.
      if (!routeShowsClub(model, message.group.publicId)) return [model, []];
      return [
        { ...model, currentGroup: message.group },
        [ReplaceUrl({ href: clubHref(message.group, model.pendingLinkedBook) })],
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
          // A club is its open book, so loading one asks which book this device
          // was last reading before deciding what the page shows.
          (current) =>
            linkedBook !== null && group.sources.includes(linkedBook)
              ? openBook(current, group, linkedBook)
              : [current, [RestoreSelectedSource({ groupId: group.groupId })]],
          run(...(linkedBook === null ? [] : [ReplaceUrl({ href: clubHref(group) })])),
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
    case "RestoredSelectedSource": {
      const group = model.currentGroup;
      if (group?.groupId !== message.groupId) return [model, []];
      const stored =
        message.sourceId !== null && group.sources.includes(message.sourceId)
          ? message.sourceId
          : (group.sources[0] ?? null);
      return stored === null || model.reader?.sourceId === stored
        ? [model, []]
        : openBook(model, group, stored);
    }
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
    case "LoadedAccountSecurity":
      return isCurrentUser(model, message.userId)
        ? [
            {
              ...model,
              accountPasskeys: message.passkeys,
              hasPassword: message.hasPassword,
              accountSecurityStatus: "ready",
            },
            [],
          ]
        : [model, []];
    case "FailedAccountSecurity":
      return isCurrentUser(model, message.userId)
        ? withError(
            { ...model, accountSecurityStatus: "failed" },
            "Account",
            "Couldn't load your sign-in methods.",
          )
        : [model, []];
    case "CompletedAccountAction":
      return combine(
        { ...model, accountBusy: false, passkeyLabel: "", currentPassword: "", newPassword: "" },
        [
          (current) => withToast(current, infoToast(message.title, message.message)),
          reloadAccountSecurity,
        ],
      );
    case "FailedAccountAction":
      return withError(
        { ...model, accountBusy: false },
        "Account",
        accountErrorMessage(message.error),
      );
    case "ChangedPasskeyLabel":
      return [{ ...model, passkeyLabel: message.label }, []];
    case "ChangedCurrentPassword":
      return [{ ...model, currentPassword: message.password }, []];
    case "ChangedNewPassword":
      return [{ ...model, newPassword: message.password }, []];
    case "SignedOut":
      return [
        // Signing out leaves you on the clubs card as an anonymous reader, not
        // staring at the form you just left.
        { ...updateSlices(model, NoSession())[0], accountBusy: false },
        [PushUrl({ href: hrefFor(Home()) })],
      ];
    case "RequestedSignOut":
      return [model, [SignOut()]];
    case "RequestedSetPassword":
      return startAccountAction(model, SetAccountPassword(message));
    case "RequestedRemovePassword":
      return startAccountAction(model, RemoveAccountPassword(message));
    case "RequestedRemovePasskey":
      return startAccountAction(model, RemoveAccountPasskey(message));
    case "RequestedUrl":
      return [model, [PushUrl({ href: message.href })]];
    case "LeftForExternalUrl":
      return [model, [LoadExternalUrl({ href: message.href })]];
    case "FailedJoin": {
      const [told, commands] = withError(model, "Invite failed", "That invite link isn't valid.");
      // The club was held back until the invite settled, so it is asked for again.
      return model.route._tag === "Club" &&
        routeShowsClub(model, publicIdFromGroupUrl(message.groupRef))
        ? [told, [...commands, LoadGroup({ groupRef: model.route.groupRef })]]
        : [told, commands];
    }
    case "FailedClientCommand":
      return withError(model, "Something went wrong", message.message);
    case "CompletedPasskeyRegistration":
      if (message.error !== null) {
        return withError(
          { ...model, accountBusy: false },
          "Passkey failed",
          accountErrorMessage(message.error),
        );
      }
      return reloadAccountSecurity({ ...model, accountBusy: false, passkeyLabel: "" });
    case "RequestedPasskeyRegistration":
      return startAccountAction(model, RegisterPasskey({ label: message.label }));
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
        sessionMode: currentSessionMode(),
      });

const noteAgentResources = makeNoteAgentResources<Model>({
  modelToRequirements: modelToNoteAgentRequirements,
});

const noteAgentSubscriptions = makeNoteAgentSubscriptions<Model>(
  (model) => model.notes.connectionKey,
);

const readerSubscriptions = makeReaderSubscriptions<Model>(
  (model) => model.reader,
  (model) => model.overlay._tag === "NoOverlay",
);
const commandShortcutSubscriptions = makeCommandShortcutSubscriptions(
  discoverUserCommands,
  (model: Model) => model.overlay._tag === "NoOverlay",
);
const paletteSubscriptions = makePaletteSubscriptions<Model>(
  (model) => model.overlay._tag === "CommandPaletteOverlay",
);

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
      modelToDependencies: (model) => ({ open: model.overlay._tag !== "NoOverlay" }),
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
            windowEvent("pointerup", EndedSplitDrag()),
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
              h.OnPointerDown(() => Option.some(StartedSplitDrag())),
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

/** Whatever overlay is up, over whichever page is showing. Each module owns its
 *  own markup; the host owns only which one is on screen. */
export const overlayView = (model: Model, h: HtmlBuilder<Message>): Html[] => {
  switch (model.overlay._tag) {
    case "CommandPaletteOverlay":
      return [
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
        ),
      ];
    case "LoginOverlay":
      return [loginModalView(model, h)];
    case "InfoOverlay":
      return [infoView(model.info, { onClose: ClosedOverlay() }, h)];
    case "SettingsOverlay":
      return [
        settingsView(
          model.settings,
          {
            book: model.currentGroup === null ? null : settingsBook(model, model.currentGroup),
            signedIn: viewerOf(model) !== null,
            onClose: ClosedOverlay(),
            accountSection: accountSectionView(model, h),
          },
          h,
        ),
      ];
    case "UploadOverlay":
      return model.currentGroup === null
        ? []
        : [uploadView(model.upload, { group: model.currentGroup, onClose: ClosedOverlay() }, h)];
    case "PresenceOverlay": {
      const group = model.currentGroup;
      if (group === null) return [];
      const roster = {
        members: model.members,
        peers: model.notes.peers,
        viewerRole: model.membership?.role ?? "visitor",
      };
      return [
        presenceView(
          model.presence,
          {
            group,
            ...roster,
            viewerId: viewerOf(model)?.id ?? "",
            onClose: ClosedOverlay(),
            inviteControls: inviteControlsView(
              model.invite,
              {
                group,
                ...(model.reader && { sourceId: model.reader.sourceId }),
                children: [presencePeopleView(model.presence, roster, h)],
              },
              h,
            ),
            backupControls: [backupControlsView(model.settings, group, h)],
          },
          h,
        ),
      ];
    }
    case "InviteOverlay": {
      const overlay = model.overlay;
      const group = model.groups.find((candidate) => groupUrlName(candidate) === overlay.groupRef);
      return group === undefined
        ? []
        : [
            inviteView(
              model.invite,
              overlay.sourceId === undefined
                ? { group, onClose: ClosedOverlay() }
                : { group, onClose: ClosedOverlay(), sourceId: overlay.sourceId },
              h,
            ),
          ];
    }
    default:
      return [];
  }
};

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

/** A double-click turns the text into a field that saves on blur or Enter and
 *  abandons on Escape. */
const renamableTitle = (model: Model, value: string, h: HtmlBuilder<Message>): Html => {
  if (!can(model, GroupAction.RenameClub)) {
    return h.h1([], [value]);
  }
  return model.renamingClub
    ? h.input([
        h.Class("topbar-title-edit"),
        h.Autofocus(true),
        h.AriaLabel("club name"),
        h.Value(model.renameDraft),
        h.OnInput((next) => ChangedRenameDraft({ value: next })),
        h.OnBlur(CommittedRename()),
        h.OnKeyDownPreventDefault((key) =>
          key === "Enter"
            ? Option.some(CommittedRename())
            : key === "Escape"
              ? Option.some(CancelledRename())
              : Option.none(),
        ),
      ])
    : h.h1(
        [h.Title("Double-click to rename the club"), h.OnDoubleClick(StartedRename({ value }))],
        [value],
      );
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
              onClick: OpenedOverlay({ overlay: InviteOverlay({ groupRef: groupUrlName(group) }) }),
            },
            ["invite"],
          ),
        ],
      ),
    ),
  );

const createClubView = (model: Model, h: HtmlBuilder<Message>): Html =>
  model.creatingClub
    ? h.form(
        [h.Class("home-create"), h.OnSubmit(SubmittedNewGroup())],
        [
          h.input([
            h.Type("text"),
            h.AriaLabel("Club name"),
            h.Placeholder("club name"),
            h.Value(model.newGroupName),
            h.OnInput((name) => ChangedNewGroupName({ name })),
            h.OnKeyDownPreventDefault((key) =>
              key === "Escape" ? Option.some(CancelledCreatingClub()) : Option.none(),
            ),
          ]),
          h.button(
            [
              h.Type("submit"),
              h.Class("home-create-confirm"),
              h.AriaLabel("create"),
              h.Title("Create club"),
              h.Disabled(model.newGroupName === "" || model.newGroupPending),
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
        model.newGroupError === null ? null : h.p([h.Class("login-error")], [model.newGroupError]),
        h.div([h.Class("home-clubs")], [clubList(model, h)]),
      ],
    ),
    h.div([h.Class("home-corner home-corner--credit")], ["a project by Byron Li"]),
  ]);

/** Signing in is a modal over whatever page is showing, rather than a page of
 *  its own. */
export const loginModalView = (model: Model, h: HtmlBuilder<Message>): Html =>
  modalView({ title: "sign in", onClose: DismissedLogin() }, h, [
    h.div(
      [h.Class("modal-body")],
      [
        model.loginStep === "done"
          ? h.p([h.Class("modal-success")], ["\u2713 Sign in successful"])
          : model.loginStep === "email"
            ? loginEmailForm(model, h)
            : loginCodeForm(model, h),
        model.loginError === null ? null : h.p([h.Class("login-error")], [model.loginError]),
      ],
    ),
  ]);

const loginEmailForm = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.form(
    [h.OnSubmit(SubmittedLogin())],
    [
      h.input([
        h.Id("login-email"),
        h.Type("email"),
        // `webauthn` is what offers a passkey from the browser's own autofill.
        h.Autocomplete("username webauthn"),
        h.AriaLabel("Email address"),
        h.Placeholder("you@example.com"),
        h.Value(model.loginEmail),
        h.OnInput((email) => ChangedLoginEmail({ email })),
      ]),
      h.input([
        h.Id("login-password"),
        h.Type("password"),
        h.Autocomplete("current-password"),
        h.AriaLabel("Password (optional)"),
        h.Placeholder("password (optional)"),
        h.Value(model.loginPassword),
        h.OnInput((password) => ChangedLoginPassword({ password })),
      ]),
      h.button(
        [
          h.Type("submit"),
          h.Class("primary"),
          h.Title(model.loginPassword === "" ? "Send a sign-in code" : "Sign in with password"),
          h.Disabled(model.loginBusy || model.loginEmail === ""),
        ],
        [model.loginPassword === "" ? "send code" : "sign in"],
      ),
      model.passkeysAvailable
        ? buttonView(
            h,
            {
              className: "login-passkey plain-button",
              title: "Sign in with a passkey",
              disabled: model.loginBusy || model.loginEmail === "",
              onClick: RequestedPasskeyLogin(),
            },
            ["use a passkey"],
          )
        : null,
    ],
  );

const loginCodeForm = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.form(
    [h.OnSubmit(SubmittedLoginCode())],
    [
      h.p([h.Class("modal-note")], [`Enter the code we sent to ${model.loginEmail}.`]),
      h.input([
        h.Id("login-code"),
        h.Type("text"),
        h.InputMode("numeric"),
        h.AriaLabel("Verification code"),
        h.Placeholder("6-digit code"),
        h.Value(model.loginCode),
        h.OnInput((code) => ChangedLoginCode({ code })),
      ]),
      h.button(
        [
          h.Type("submit"),
          h.Class("primary"),
          h.Title("Verify code"),
          h.Disabled(model.loginBusy || model.loginCode === ""),
        ],
        ["verify"],
      ),
    ],
  );

const accountItemView = (
  heading: string,
  description: string | null,
  controls: readonly Html[],
  h: HtmlBuilder<Message>,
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

const passkeyControls = (model: Model, h: HtmlBuilder<Message>): Html[] => [
  ...(model.accountPasskeys.length === 0
    ? []
    : [
        h.ul(
          [h.Class("account-passkey-list")],
          model.accountPasskeys.map(({ id, label }) =>
            h.li(
              [h.Key(id), h.Class("account-passkey")],
              [
                h.span([h.Class("account-passkey-label truncate")], [label]),
                buttonView(
                  h,
                  {
                    className: "login-link plain-button",
                    title: "Remove this passkey",
                    onClick: RequestedRemovePasskey({ id }),
                  },
                  ["remove"],
                ),
              ],
            ),
          ),
        ),
      ]),
  h.div(
    [h.Class("account-passkey-add")],
    [
      h.input([
        h.Type("text"),
        h.AriaLabel("Passkey name"),
        h.Placeholder("passkey name (optional)"),
        h.Value(model.passkeyLabel),
        h.OnInput((label) => ChangedPasskeyLabel({ label })),
      ]),
      buttonView(
        h,
        {
          className: "settings-action",
          title: "Add a passkey",
          disabled: model.accountBusy,
          onClick: RequestedPasskeyRegistration({
            label: model.passkeyLabel.trim() === "" ? "Passkey" : model.passkeyLabel,
          }),
        },
        ["add passkey"],
      ),
    ],
  ),
];

/** Account settings are a page of the settings modal rather than a screen of
 *  their own. */
export const accountSectionView = (model: Model, h: HtmlBuilder<Message>): Html[] => {
  if (model.accountSecurityStatus === "loading") {
    return [loadingView(h, "loading--settings-detail")];
  }
  if (model.accountSecurityStatus === "failed") {
    return [
      h.p(
        [h.Class("settings-item-desc"), h.Role("status")],
        ["Couldn't load your sign-in methods."],
      ),
    ];
  }
  const { hasPassword } = model;
  return [
    accountItemView(
      "Passkeys",
      "Sign in with Face ID, Touch ID, or a security key.",
      model.passkeysAvailable
        ? passkeyControls(model, h)
        : [h.p([h.Class("settings-item-desc")], ["This browser doesn't support passkeys."])],
      h,
    ),
    accountItemView(
      "Password",
      null,
      [
        h.form(
          [
            h.Class("account-password-form"),
            h.OnSubmit(
              RequestedSetPassword(
                hasPassword
                  ? { password: model.newPassword, currentPassword: model.currentPassword }
                  : { password: model.newPassword },
              ),
            ),
          ],
          [
            hasPassword
              ? h.input([
                  h.Type("password"),
                  h.Autocomplete("current-password"),
                  h.AriaLabel("Current password"),
                  h.Placeholder("current password"),
                  h.Value(model.currentPassword),
                  h.OnInput((password) => ChangedCurrentPassword({ password })),
                ])
              : null,
            h.input([
              h.Type("password"),
              h.Autocomplete("new-password"),
              h.AriaLabel("New password"),
              h.Placeholder(hasPassword ? "new password" : "password"),
              h.Value(model.newPassword),
              h.OnInput((password) => ChangedNewPassword({ password })),
            ]),
            h.button(
              [
                h.Type("submit"),
                h.Class("settings-action"),
                h.Title(hasPassword ? "Change password" : "Set password"),
                h.Disabled(
                  model.accountBusy ||
                    model.newPassword === "" ||
                    (hasPassword && model.currentPassword === ""),
                ),
              ],
              [hasPassword ? "change" : "set password"],
            ),
            hasPassword
              ? buttonView(
                  h,
                  {
                    className: "login-link plain-button",
                    title: "Remove password",
                    disabled: model.accountBusy || model.currentPassword === "",
                    onClick: RequestedRemovePassword({ currentPassword: model.currentPassword }),
                  },
                  ["remove"],
                )
              : null,
          ],
        ),
      ],
      h,
    ),
  ];
};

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

/** Toasts, newest first, each dismissable, each carrying the dwell time the
 *  stylesheet animates against. */
const toastViewportView = (model: Model, h: HtmlBuilder<Message>): Html =>
  h.div(
    [h.Class("toast-viewport"), h.AriaLive("polite"), h.AriaAtomic(false)],
    model.toasts.map((toast) =>
      h.div(
        [
          h.Key(toast.id),
          h.Class(`toast toast--${toast.type}`),
          h.Style({ "--toast-duration": `${toast.durationMs}ms` }),
        ],
        [
          h.div(
            [h.Class("toast-head")],
            [
              h.strong([], [toast.title]),
              buttonView(
                h,
                {
                  ariaLabel: "dismiss toast",
                  title: "Dismiss",
                  onClick: DismissedToast({ id: toast.id }),
                },
                ["x"],
              ),
            ],
          ),
          h.div([h.Class("toast-body")], [h.p([], [toast.message])]),
        ],
      ),
    ),
  );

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
      ...(model.session._tag === "AnonymousSession" &&
      model.route._tag === "Club" &&
      model.overlay._tag === "NoOverlay"
        ? [loginModalView(model, h)]
        : overlayView(model, h)),
      model.toasts.length === 0 ? null : toastViewportView(model, h),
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
