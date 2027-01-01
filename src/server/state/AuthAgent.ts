import { ServerOwnedAgent } from "./serverOwnedAgent.ts";
import * as Record from "effect/Record";
import { monotonicFactory } from "ulidx";
import { constantTimeEqual, sha256Hex } from "../../shared/crypto.ts";
import type { StoredReadingPosition } from "../../shared/types/readingPositions.ts";
import { bookmarkKey, sameBookmark, type StoredBookmark } from "../../shared/types/bookmarks.ts";
import { bookKey, isNewer, type BookRecord } from "../../shared/types/bookRecords.ts";
import { withAvatar } from "../../shared/types/profiles.ts";
import type { ReadMark } from "../../shared/types/readBooks.ts";
import { mergeUserPrefs, type UserPrefs } from "../../shared/types/userPrefs.ts";
import type { Env } from "../env.ts";
import { hashPassword, verifyPassword, type PasswordHash } from "../auth/password.ts";
import type { StoredCredential } from "../auth/webauthn.ts";
import { sendLoginCode } from "../services/email.ts";
import { avatarScope, deleteImages } from "../services/images.ts";

const ulid = monotonicFactory();
const encoder = new TextEncoder();

export interface User {
  id: string;
  email: string;
  displayName: string;
  avatarImageId?: string;
  createdAt: string;
  groupIds: string[];
  clubDisplayNames?: Record<string, string>;
}

/** How an account appears in one club's roster. */
interface ClubProfile {
  name: string;
  avatarImageId?: string;
}

function clubProfile(user: User, groupId: string): ClubProfile {
  const name = user.clubDisplayNames?.[groupId] ?? user.displayName;
  return withAvatar({ name }, user.avatarImageId);
}

/** The later change wins whichever device it came from, and a tie goes to the one arriving. */
const laterOf = <A extends BookRecord>(held: A | undefined, arriving: A): A =>
  held && isNewer(held, arriving) ? held : arriving;

interface PendingCode {
  hash: string;
  expiresAt: number;
  attempts: number;
}

interface RateWindow {
  windowStart: number;
  sends: number;
}

interface RegChallenge {
  challenge: string;
  expiresAt: number;
}

export interface AuthState {
  user: User | null;
  pending: PendingCode | null;
  rate: RateWindow | null;
  prefs?: UserPrefs;
  readingPositions?: Record<string, StoredReadingPosition>;
  bookmarks?: Record<string, StoredBookmark>;
  readMarks?: Record<string, ReadMark>;
  password?: PasswordHash | null;
  credentials?: StoredCredential[];
  regChallenge?: RegChallenge | null;
  pwRate?: RateWindow | null;
  /** Avatars replaced before each purge named its own image. */
  retiredAvatars?: Record<string, number>;
  /** Passkey login challenges already accepted, until each one's signed expiry. */
  usedLoginChallenges?: Record<string, number>;
}

export type AuthFailureReason =
  | "no_pending"
  | "expired"
  | "too_many_attempts"
  | "bad_code"
  | "no_password"
  | "rate_limited"
  | "bad_password"
  | "no_user"
  | "bad_current";

type AuthFailure<R extends AuthFailureReason> = { ok: false; reason: R };
type SignInResult<R extends AuthFailureReason> = { ok: true; user: User } | AuthFailure<R>;
type PasswordResult<R extends AuthFailureReason> = { ok: true } | AuthFailure<R>;
type CurrentPasswordResult = PasswordResult<"no_user" | "bad_current" | "rate_limited">;

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_SENDS_PER_WINDOW = 5;
const MAX_PW_ATTEMPTS_PER_WINDOW = 10;
const REG_CHALLENGE_TTL_MS = 5 * 60 * 1000;
// Groups may still show a replaced avatar until their projection converges.
const AVATAR_GRACE_SECONDS = 7 * 24 * 60 * 60;

const openWindow = (rate: RateWindow | null | undefined, now: number): RateWindow =>
  rate && now - rate.windowStart < RATE_WINDOW_MS ? rate : { windowStart: now, sends: 0 };

function hashCode(email: string, code: string): Promise<string> {
  return sha256Hex(encoder.encode(`${email}:${code}`).buffer);
}

function generateCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return n.toString().padStart(6, "0");
}

export class AuthAgent extends ServerOwnedAgent<Env, AuthState> {
  initialState: AuthState = {
    user: null,
    pending: null,
    rate: null,
    password: null,
    credentials: [],
    regChallenge: null,
    pwRate: null,
  };

  async startLogin(email: string): Promise<boolean> {
    const now = Date.now();
    const rate = openWindow(this.state.rate, now);
    if (rate.sends >= MAX_SENDS_PER_WINDOW) return false;

    const code = generateCode();
    const hash = await hashCode(email, code);
    this.patchState({
      pending: { hash, expiresAt: now + CODE_TTL_MS, attempts: 0 },
      rate: { ...rate, sends: rate.sends + 1 },
    });
    await sendLoginCode(this.env, email, code);
    return true;
  }

  async verifyLogin(
    email: string,
    code: string,
  ): Promise<SignInResult<"no_pending" | "expired" | "too_many_attempts" | "bad_code">> {
    const pending = this.state.pending;
    if (!pending) return { ok: false, reason: "no_pending" };
    if (Date.now() > pending.expiresAt) {
      this.patchState({ pending: null });
      return { ok: false, reason: "expired" };
    }
    if (pending.attempts >= MAX_ATTEMPTS) {
      this.patchState({ pending: null });
      return { ok: false, reason: "too_many_attempts" };
    }

    // Counted before the hash is awaited, so guesses sent at once cannot share an attempt.
    this.patchState({ pending: { ...pending, attempts: pending.attempts + 1 } });
    const hash = await hashCode(email, code);
    if (!constantTimeEqual(hash, pending.hash)) {
      return { ok: false, reason: "bad_code" };
    }

    const user = this.upsertUser(email);
    this.patchState({ user, pending: null });
    return { ok: true, user };
  }

  devLogin(email: string): User {
    const user = this.upsertUser(email);
    this.patchState({ user, pending: null });
    return user;
  }

  getUser(): User | null {
    return this.state.user;
  }

  /** Commits the new avatar, then projects it into every Group. The replaced
   *  file outlives the swap by a grace period so stale projections still resolve. */
  async setAvatarImageId(imageId: string): Promise<User | null> {
    const current = this.state.user;
    if (!current) return null;
    const user = { ...current, avatarImageId: imageId };
    this.patchState({ user });
    if (current.avatarImageId) {
      await this.schedule(AVATAR_GRACE_SECONDS, "purgeRetiredAvatars", current.avatarImageId);
    }
    await this.projectProfile(user.groupIds);
    return user;
  }

  /** Runs scheduled before the payload named its image purge what the state still lists. */
  async purgeRetiredAvatars(imageId?: string | null): Promise<void> {
    const { user, retiredAvatars } = this.state;
    if (!user) return;
    // Restoring a backup can put a replaced avatar back in use.
    const retired = (imageId ? [imageId] : Object.keys(retiredAvatars ?? {})).filter(
      (id) => id !== user.avatarImageId,
    );
    if (retired.length === 0) return;
    await this.reconcile("purgeRetiredAvatars", imageId, async () => {
      await deleteImages(this.env, avatarScope(user.id), retired);
      if (!imageId) this.patchState({ retiredAvatars: {} });
    });
  }

  async setClubDisplayName(groupId: string, displayName: string): Promise<User | null> {
    const user = this.state.user;
    if (!user) return null;
    const next = {
      ...user,
      clubDisplayNames: { ...user.clubDisplayNames, [groupId]: displayName },
    };
    this.patchState({ user: next });
    await this.projectProfile([groupId]);
    return next;
  }

  /** Carries this account's current per-Group name and avatar into each Group's roster. */
  async projectProfile(groupIds: string[]): Promise<void> {
    const user = this.state.user;
    if (!user) return;
    await this.reconcile("projectProfile", groupIds, () =>
      Promise.all(
        groupIds.map((groupId) => {
          const { name, avatarImageId } = clubProfile(user, groupId);
          return this.env.GroupAgent.getByName(groupId).setMemberProfile(
            user.id,
            name,
            avatarImageId,
          );
        }),
      ),
    );
  }

  // Every password guess, at sign-in or when changing it, draws on one window,
  // so a stolen session cannot brute-force the current password either.
  private async checkPassword<R extends AuthFailureReason>(
    candidate: string,
    stored: PasswordHash,
    wrong: R,
  ): Promise<PasswordResult<R | "rate_limited">> {
    const rate = openWindow(this.state.pwRate, Date.now());
    if (rate.sends >= MAX_PW_ATTEMPTS_PER_WINDOW) return { ok: false, reason: "rate_limited" };
    this.patchState({ pwRate: { ...rate, sends: rate.sends + 1 } });
    if (!(await verifyPassword(candidate, stored))) return { ok: false, reason: wrong };
    this.patchState({ pwRate: null });
    return { ok: true };
  }

  async loginWithPassword(
    email: string,
    password: string,
  ): Promise<SignInResult<"no_password" | "rate_limited" | "bad_password">> {
    const stored = this.state.password;
    if (!stored) return { ok: false, reason: "no_password" };
    const checked = await this.checkPassword(password, stored, "bad_password");
    if (!checked.ok) return checked;
    const user = this.upsertUser(email);
    this.patchState({ user });
    return { ok: true, user };
  }

  // An account without a password needs no current one to set the first.
  private async checkCurrentPassword(current: string | undefined): Promise<CurrentPasswordResult> {
    if (!this.state.user) return { ok: false, reason: "no_user" };
    const stored = this.state.password;
    if (!stored) return { ok: true };
    if (!current) return { ok: false, reason: "bad_current" };
    return await this.checkPassword(current, stored, "bad_current");
  }

  async setPassword(next: string, current?: string): Promise<CurrentPasswordResult> {
    const checked = await this.checkCurrentPassword(current);
    if (!checked.ok) return checked;
    const password = await hashPassword(next);
    this.patchState({ password, pwRate: null });
    return { ok: true };
  }

  async removePassword(current: string): Promise<CurrentPasswordResult> {
    const checked = await this.checkCurrentPassword(current);
    if (!checked.ok) return checked;
    this.patchState({ password: null });
    return { ok: true };
  }

  listCredentials(): StoredCredential[] {
    return this.state.credentials ?? [];
  }

  getAccountSecurity() {
    return {
      passkeys: this.listCredentials().map(({ id, label, createdAt }) => ({
        id,
        label,
        createdAt,
      })),
      hasPassword: Boolean(this.state.password),
    };
  }

  getCredentialById(id: string): StoredCredential | null {
    return this.listCredentials().find((c) => c.id === id) ?? null;
  }

  startRegistration(challenge: string): void {
    this.patchState({ regChallenge: { challenge, expiresAt: Date.now() + REG_CHALLENGE_TTL_MS } });
  }

  takeRegistrationChallenge(): string | null {
    const pending = this.state.regChallenge;
    this.patchState({ regChallenge: null });
    if (!pending || Date.now() > pending.expiresAt) return null;
    return pending.challenge;
  }

  /** Accepts a signed login challenge once; a replay before its expiry is refused. */
  consumeLoginChallenge(challenge: string, expiresAt: number): boolean {
    const now = Date.now();
    const live = Record.filter(this.state.usedLoginChallenges ?? {}, (exp) => exp >= now);
    if (Object.hasOwn(live, challenge)) return false;
    this.patchState({ usedLoginChallenges: { ...live, [challenge]: expiresAt } });
    return true;
  }

  addCredential(credential: StoredCredential): void {
    const existing = this.listCredentials().filter((c) => c.id !== credential.id);
    this.patchState({ credentials: [...existing, credential] });
  }

  bumpCounter(id: string, counter: number): void {
    this.patchState({
      credentials: this.listCredentials().map((c) => (c.id === id ? { ...c, counter } : c)),
    });
  }

  removeCredential(id: string): boolean {
    const before = this.listCredentials();
    const after = before.filter((c) => c.id !== id);
    if (after.length === before.length) return false;
    this.patchState({ credentials: after });
    return true;
  }

  getPrefs(): UserPrefs {
    return mergeUserPrefs(this.state.prefs);
  }

  setPrefs(sent: UserPrefs): UserPrefs {
    const { shareReadBooks = true } = this.getPrefs().reader;
    const prefs = { ...sent, reader: { shareReadBooks, ...sent.reader } };
    this.patchState({ prefs });
    return prefs;
  }

  getReadingPosition(groupId: string, sourceId: string): StoredReadingPosition | null {
    return this.state.readingPositions?.[bookKey({ groupId, sourceId })] ?? null;
  }

  getReadingPositions(): StoredReadingPosition[] {
    return Object.values(this.state.readingPositions ?? {});
  }

  setReadingPosition(position: StoredReadingPosition): StoredReadingPosition {
    const key = bookKey(position);
    const later = laterOf(this.state.readingPositions?.[key], position);
    if (later === position)
      this.patchState({ readingPositions: { ...this.state.readingPositions, [key]: position } });
    return later;
  }

  getBookmarks(groupId: string, sourceId: string): StoredBookmark[] {
    const book = bookKey({ groupId, sourceId });
    return Object.values(this.state.bookmarks ?? {}).filter(
      (bookmark) => bookKey(bookmark) === book,
    );
  }

  setBookmark(bookmark: StoredBookmark): StoredBookmark[] {
    const key = bookmarkKey(bookmark);
    const held = this.state.bookmarks?.[key];
    if (laterOf(held, bookmark) === bookmark && !(held && sameBookmark(held, bookmark))) {
      this.patchState({ bookmarks: { ...this.state.bookmarks, [key]: bookmark } });
    }
    return this.getBookmarks(bookmark.groupId, bookmark.sourceId);
  }

  getReadMarks(): ReadMark[] {
    return Object.values(this.state.readMarks ?? {});
  }

  /** The books of one club this reader lets its members know they have read. */
  sharedReadBooks(groupId: string): string[] {
    return this.getPrefs().reader.shareReadBooks === false
      ? []
      : this.getReadMarks()
          .filter((mark) => mark.read && mark.groupId === groupId)
          .map((mark) => mark.sourceId);
  }

  setReadMark(mark: ReadMark): ReadMark {
    const key = bookKey(mark);
    const later = laterOf(this.state.readMarks?.[key], mark);
    if (later === mark) this.patchState({ readMarks: { ...this.state.readMarks, [key]: mark } });
    return later;
  }

  /** Links a Group into this account and answers with the profile its roster should show.
   *  Self-heals a missing user record from the caller's signed-session identity. */
  addGroup(groupId: string, identity: { id: string; email: string; name: string }): ClubProfile {
    const user = this.state.user ?? {
      id: identity.id,
      email: identity.email,
      displayName: identity.name,
      createdAt: new Date().toISOString(),
      groupIds: [],
    };
    if (!user.groupIds.includes(groupId)) {
      this.patchState({ user: { ...user, groupIds: [...user.groupIds, groupId] } });
    }
    return clubProfile(user, groupId);
  }

  removeGroup(groupId: string): void {
    const user = this.state.user;
    if (!user || !user.groupIds.includes(groupId)) return;
    const others = <A>(byKey: Record<string, A> = {}) =>
      Record.filter(byKey, (_, key) => !key.startsWith(`${groupId}:`));
    const { [groupId]: _removedName, ...clubDisplayNames } = user.clubDisplayNames ?? {};
    this.patchState({
      user: { ...user, groupIds: user.groupIds.filter((id) => id !== groupId), clubDisplayNames },
      readingPositions: others(this.state.readingPositions),
      bookmarks: others(this.state.bookmarks),
      readMarks: others(this.state.readMarks),
    });
  }

  getGroupIds(): string[] {
    return this.state.user?.groupIds ?? [];
  }

  private upsertUser(email: string): User {
    if (this.state.user) return this.state.user;
    return {
      id: ulid(),
      email,
      displayName: email.split("@")[0],
      createdAt: new Date().toISOString(),
      groupIds: [],
    };
  }
}
