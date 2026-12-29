import { getAgentByName } from "agents";
import { ServerOwnedAgent } from "./serverOwnedAgent.ts";
import * as Encoding from "effect/Encoding";
import * as Record from "effect/Record";
import {
  GroupFailureReason,
  GroupRole,
  type BookMetadataPatch,
  type GroupSummary,
  type RosterEntry,
  type SourceMeta,
} from "../../shared/types/groups.ts";
import type { SourceKind } from "../../shared/types/sources.ts";
import { withAvatar } from "../../shared/types/profiles.ts";
import type { Identity } from "../../shared/http/middleware.ts";
import { groupUrlName, slugForGroup } from "../../shared/groupUrls.ts";
import { canonicalEmail } from "../../shared/email.ts";
import { deleteImagesForScope } from "../services/images.ts";
import { REGISTRY_ID } from "./registryId.ts";
import type { Env } from "../env.ts";
import { GroupAction, permits } from "../../shared/groupPermissions.ts";

export interface Member {
  role: GroupRole;
  name: string;
  email: string;
  joinedAt: string;
  avatarImageId?: string;
}

interface InviteLink {
  token: string;
  clubRef: string;
  displayName: string;
  sourceId: string | null;
}

interface Invite {
  email: string;
  createdAt: number;
}

export interface GroupState {
  groupId: string;
  name: string;
  publicId: string;
  displayName: string;
  ownerId: string;
  members: Record<string, Member>;
  sources: string[];
  sourceMeta: Record<string, SourceMeta>;
  invites: Record<string, Invite>;
  openInvite: string;
  bookTitles: Record<string, string>;
  createdAt: string;
  /** Set when the Group is deleted: who still holds it in their account index. */
  pendingDeletion?: { members: Identity[] };
}

type GroupFailure = { ok: false; reason: GroupFailureReason };

/** A Group Control Plane answer: the payload on success, else the refusal the HTTP seam translates. */
export type GroupResult<A extends object = object> = ({ ok: true } & A) | GroupFailure;

type SummaryResult = GroupResult<{ summary: GroupSummary }>;

const refuse = (reason: GroupFailureReason): GroupFailure => ({ ok: false, reason });

/** Books added before `addedBy` was recorded belong to the club's owner. */
const attributed = (sourceMeta: Record<string, SourceMeta> | undefined, ownerId: string) =>
  Record.map(sourceMeta ?? {}, (meta) => ({ ...meta, addedBy: meta.addedBy || ownerId }));

export interface GroupView {
  group: GroupSummary;
  membership: { isMember: boolean; role: GroupRole | null };
  members: RosterEntry[];
}

function token(): string {
  return Encoding.encodeHex(crypto.getRandomValues(new Uint8Array(16)));
}

function rosterEntry(id: string, { name, email, role, avatarImageId }: Member): RosterEntry {
  return withAvatar({ id, name, email, role }, avatarImageId);
}

export class GroupAgent extends ServerOwnedAgent<Env, GroupState> {
  initialState: GroupState = {
    groupId: "",
    name: "",
    publicId: "",
    displayName: "",
    ownerId: "",
    members: {},
    sources: [],
    sourceMeta: {},
    invites: {},
    openInvite: "",
    bookTitles: {},
    createdAt: "",
  };

  override async onStart(): Promise<void> {
    if (!this.state.pendingDeletion) return;
    await this.schedule(0, "finishDeletion", undefined, { idempotent: true });
  }

  async create(displayName: string, publicId: string, owner: Identity): Promise<SummaryResult> {
    if (this.state.groupId !== "") return refuse(GroupFailureReason.Exists);
    const now = new Date().toISOString();
    this.setState({
      ...this.initialState,
      groupId: this.name,
      name: slugForGroup(displayName),
      publicId,
      displayName,
      ownerId: owner.id,
      members: {
        [owner.id]: { role: GroupRole.Owner, name: owner.name, email: owner.email, joinedAt: now },
      },
      createdAt: now,
    });
    await this.indexMember(owner);
    return this.answer();
  }

  // The shared precondition for every member-only mutation: the group must
  // exist and the caller must already belong to it. Returning the failure shape
  // directly lets callers `if (!guard.ok) return guard;`.
  private requireMember(callerId: string): GroupResult<{ role: GroupRole }> {
    if (this.state.groupId === "") return refuse(GroupFailureReason.NotFound);
    const member = this.state.members[callerId];
    if (!member) return refuse(GroupFailureReason.NotMember);
    return { ok: true, role: member.role };
  }

  private requireAction(callerId: string, action: GroupAction): GroupResult<{ role: GroupRole }> {
    const guard = this.requireMember(callerId);
    if (!guard.ok) return guard;
    return permits(guard.role, action) ? guard : refuse(GroupFailureReason.Forbidden);
  }

  private requireBook(
    callerId: string,
    sourceId: string,
    own: GroupAction,
    any: GroupAction,
  ): GroupResult<{ meta: SourceMeta }> {
    const guard = this.requireMember(callerId);
    if (!guard.ok) return guard;
    const meta = this.state.sourceMeta[sourceId];
    if (!meta || !this.state.sources.includes(sourceId)) {
      return refuse(GroupFailureReason.BadSource);
    }
    const action = callerId === (meta.addedBy || this.state.ownerId) ? own : any;
    return permits(guard.role, action) ? { ok: true, meta } : refuse(GroupFailureReason.Forbidden);
  }

  private answer(): SummaryResult {
    return { ok: true, summary: this.summary() };
  }

  invite(callerId: string, email: string, sourceId?: string): GroupResult<InviteLink> {
    const guard = this.requireAction(callerId, GroupAction.InviteMember);
    if (!guard.ok) return guard;

    const normalized = canonicalEmail(email);
    const existing = Object.entries(this.state.invites).find(([, inv]) => inv.email === normalized);
    if (existing) return this.inviteLink(existing[0], sourceId);

    const t = token();
    this.patchState({
      invites: { ...this.state.invites, [t]: { email: normalized, createdAt: Date.now() } },
    });
    return this.inviteLink(t, sourceId);
  }

  async redeem(t: string, user: Identity): Promise<SummaryResult> {
    if (this.state.groupId === "") return refuse(GroupFailureReason.NotFound);
    if (this.state.members[user.id]) return this.answer();

    if (this.state.openInvite !== "" && t === this.state.openInvite) {
      await this.join(user, this.state.invites);
      return this.answer();
    }

    const invite = this.state.invites[t];
    if (!invite || !Object.hasOwn(this.state.invites, t))
      return refuse(GroupFailureReason.BadInvite);
    if (invite.email !== canonicalEmail(user.email)) {
      return refuse(GroupFailureReason.WrongEmail);
    }

    const { [t]: _used, ...rest } = this.state.invites;
    await this.join(user, rest);
    return this.answer();
  }

  openInvite(callerId: string, rotate: boolean, sourceId?: string): GroupResult<InviteLink> {
    const guard = this.requireAction(callerId, GroupAction.InviteMember);
    if (!guard.ok) return guard;
    if (rotate || this.state.openInvite === "") {
      this.patchState({ openInvite: token() });
    }
    return this.inviteLink(this.state.openInvite, sourceId);
  }

  private inviteLink(inviteToken: string, sourceId?: string): GroupResult<InviteLink> {
    const { displayName, name, publicId, sources } = this.state;
    return {
      ok: true,
      token: inviteToken,
      clubRef: groupUrlName({ slug: name || slugForGroup(displayName), publicId: publicId ?? "" }),
      displayName,
      sourceId: sourceId !== undefined && sources?.includes(sourceId) ? sourceId : null,
    };
  }

  roster(): RosterEntry[] {
    return Object.entries(this.state.members).map(([id, member]) => rosterEntry(id, member));
  }

  memberProfile(userId: string): RosterEntry | null {
    const member = this.state.members[userId];
    return member ? rosterEntry(userId, member) : null;
  }

  /** What `userId` may see of the Group: everything for a member; for anyone
   *  else only enough to recognise the club and redeem an invite to it. */
  view(user: Identity): GroupView | null {
    if (this.state.groupId === "") return null;
    const member = this.state.members[user.id];
    if (!member) {
      return {
        group: { ...this.summary(), sources: [], bookTitles: {}, sourceMeta: {} },
        membership: { isMember: false, role: null },
        members: [],
      };
    }
    // Re-links a club list and refreshes a roster entry that drifted from the
    // account. Off the response path: both are no-ops once the two agree.
    this.ctx.waitUntil(this.indexMember(user));
    return {
      group: this.summary(),
      membership: { isMember: true, role: member.role },
      members: this.roster(),
    };
  }

  async setMemberProfile(userId: string, name: string, avatarImageId?: string): Promise<void> {
    const member = this.state.members[userId];
    if (!member) return;
    const { avatarImageId: _oldAvatar, ...base } = member;
    const next = withAvatar({ ...base, name }, avatarImageId);
    if (next.name !== member.name || avatarImageId !== member.avatarImageId) {
      this.patchState({ members: { ...this.state.members, [userId]: next } });
      await this.projectMember(userId);
    }
  }

  renameGroup(callerId: string, title: string): SummaryResult {
    const guard = this.requireAction(callerId, GroupAction.RenameClub);
    if (!guard.ok) return guard;
    this.patchState({ name: slugForGroup(title), displayName: title });
    return this.answer();
  }

  assignPublicUrl(publicId: string): GroupSummary | null {
    if (this.state.groupId === "") return null;
    if (this.state.publicId) return this.summary();
    this.patchState({ name: slugForGroup(this.state.displayName), publicId });
    return this.summary();
  }

  renameBook(callerId: string, sourceId: string, title: string): SummaryResult {
    const guard = this.requireAction(callerId, GroupAction.RenameBook);
    if (!guard.ok) return guard;
    if (!this.state.sources.includes(sourceId)) return refuse(GroupFailureReason.BadSource);
    this.patchState({ bookTitles: { ...this.state.bookTitles, [sourceId]: title } });
    return this.answer();
  }

  resolveBookTitle(callerId: string, sourceId: string, title: string): SummaryResult {
    const guard = this.requireAction(callerId, GroupAction.RenameBook);
    if (!guard.ok) return guard;
    if (!this.state.sources.includes(sourceId)) return refuse(GroupFailureReason.BadSource);
    const meta = this.state.sourceMeta[sourceId];
    if (!meta || (meta.title ?? "") !== "") return this.answer();
    this.patchState({ sourceMeta: { ...this.state.sourceMeta, [sourceId]: { ...meta, title } } });
    return this.answer();
  }

  private async join(user: Identity, invites: Record<string, Invite>): Promise<void> {
    const now = new Date().toISOString();
    this.patchState({
      members: {
        ...this.state.members,
        [user.id]: { role: GroupRole.Member, name: user.name, email: user.email, joinedAt: now },
      },
      invites,
    });
    await this.indexMember(user);
  }

  addSource(callerId: string, sourceId: string, meta: SourceMeta): SummaryResult {
    const guard = this.requireAction(callerId, GroupAction.UploadBook);
    if (!guard.ok) return guard;
    if (this.state.sources.includes(sourceId)) return this.answer();
    this.patchState({
      sources: [...this.state.sources, sourceId],
      sourceMeta: { ...this.state.sourceMeta, [sourceId]: meta },
    });
    return this.answer();
  }

  membership(userId: string): { isMember: boolean; role: GroupRole | null } {
    const member = this.state.members[userId];
    return member ? { isMember: true, role: member.role } : { isMember: false, role: null };
  }

  memberSourceKind(userId: string, sourceId: string): GroupResult<{ kind: SourceKind }> {
    if (!this.membership(userId).isMember) {
      return refuse(GroupFailureReason.NotMember);
    }
    const meta = this.state.sourceMeta?.[sourceId];
    if (this.state.groupId === "" || !this.state.sources?.includes(sourceId) || !meta) {
      return refuse(GroupFailureReason.BadSource);
    }
    return { ok: true, kind: meta.kind };
  }

  async setMemberRole(
    callerId: string,
    memberId: string,
    role: GroupRole,
  ): Promise<GroupResult<{ roster: RosterEntry[] }>> {
    const guard = this.requireMember(callerId);
    if (!guard.ok) return guard;
    // The id comes from the URL, so a name like "constructor" must not find an
    // inherited property and be stored as a member.
    const target = Object.hasOwn(this.state.members, memberId)
      ? this.state.members[memberId]
      : undefined;
    if (!target) return refuse(GroupFailureReason.BadMember);
    if (target.role === GroupRole.Owner || role === GroupRole.Owner) {
      return refuse(GroupFailureReason.Forbidden);
    }
    const action =
      target.role === GroupRole.Admin || role === GroupRole.Admin
        ? GroupAction.ChangeAdminRole
        : GroupAction.ChangeMemberRole;
    if (!permits(guard.role, action)) return refuse(GroupFailureReason.Forbidden);
    this.patchState({ members: { ...this.state.members, [memberId]: { ...target, role } } });
    await this.projectMember(memberId);
    return { ok: true, roster: this.roster() };
  }

  async deleteSource(callerId: string, sourceId: string): Promise<SummaryResult> {
    const book = this.requireBook(
      callerId,
      sourceId,
      GroupAction.DeleteOwnBook,
      GroupAction.DeleteAnyBook,
    );
    if (!book.ok) return book;
    const { [sourceId]: _meta, ...sourceMeta } = this.state.sourceMeta;
    const { [sourceId]: _title, ...bookTitles } = this.state.bookTitles;
    this.patchState({
      sources: this.state.sources.filter((id) => id !== sourceId),
      sourceMeta,
      bookTitles,
    });
    await this.removeSourceNotes(sourceId);
    return this.answer();
  }

  /** Releases a deleted book's notes. Once the catalog drops the book a repeated
   *  delete is refused, so only this object's own retries can finish the job. */
  async removeSourceNotes(sourceId: string): Promise<void> {
    await this.reconcile("removeSourceNotes", sourceId, async () => {
      if (this.state.sources.includes(sourceId)) return;
      const notes = await getAgentByName(this.env.NoteAgent, this.name);
      await notes.removeSource(sourceId);
    });
  }

  updateBookMetadata(callerId: string, sourceId: string, patch: BookMetadataPatch): SummaryResult {
    const book = this.requireBook(
      callerId,
      sourceId,
      GroupAction.EditOwnBookMetadata,
      GroupAction.EditAnyBookMetadata,
    );
    if (!book.ok) return book;
    this.patchState({
      sourceMeta: { ...this.state.sourceMeta, [sourceId]: { ...book.meta, ...patch } },
    });
    return this.answer();
  }

  /**
   * Deletion commits here first, so the Group is gone the moment this returns;
   * everything that still refers to it is released afterwards by
   * `finishDeletion`, which this object keeps retrying until it succeeds.
   */
  async deleteGroup(callerId: string): Promise<GroupResult> {
    const guard = this.requireAction(callerId, GroupAction.DeleteClub);
    if (!guard.ok) return guard;
    const members = this.roster().map(({ id, name, email }) => ({ id, name, email }));
    this.setState({ ...this.initialState, pendingDeletion: { members } });
    await this.schedule(0, "finishDeletion");
    return { ok: true };
  }

  // Every step is idempotent, and the tombstone is cleared last, so a retry
  // after any partial failure finishes the same work rather than orphaning it.
  async finishDeletion(): Promise<void> {
    const pending = this.state.pendingDeletion;
    if (!pending) return;
    await this.reconcile("finishDeletion", undefined, async () => {
      await Promise.all(
        pending.members.map(async (member) => {
          const auth = await getAgentByName(this.env.AuthAgent, canonicalEmail(member.email));
          await auth.removeGroup(this.name);
        }),
      );
      await (await getAgentByName(this.env.NoteAgent, this.name)).clear();
      await deleteImagesForScope(this.env, this.name);
      // Last, because the backup sweep finds clubs through the registry, and
      // waking this object is what resumes a deletion that lost its schedule.
      const registry = await getAgentByName(this.env.GroupRegistry, REGISTRY_ID);
      await registry.releaseGroup(this.name);
      const { pendingDeletion: _finished, ...state } = this.state;
      this.setState(state);
    });
  }

  dataAccess(
    callerId: string,
    action: GroupAction,
  ): GroupResult<{ summary: GroupSummary; role: GroupRole }> {
    const access = this.requireAction(callerId, action);
    return access.ok ? { ...access, summary: this.summary() } : access;
  }

  imageListAccess(
    callerId: string,
  ): GroupResult<{ groupId: string; names: Record<string, string> }> {
    const access = this.requireAction(callerId, GroupAction.ViewClub);
    if (!access.ok) return access;
    const names = Record.map(this.state.members, (member) => member.name);
    return { ok: true, groupId: this.state.groupId, names };
  }

  getSummary(): GroupSummary | null {
    return this.state.groupId === "" ? null : this.summary();
  }

  exportState(): GroupState {
    return { ...this.state, sourceMeta: attributed(this.state.sourceMeta, this.state.ownerId) };
  }

  importState(state: GroupState): void {
    this.setState({ ...state, sourceMeta: attributed(state.sourceMeta, state.ownerId) });
  }

  private summary(): GroupSummary {
    return {
      groupId: this.state.groupId,
      slug: this.state.name || slugForGroup(this.state.displayName),
      publicId: this.state.publicId ?? "",
      displayName: this.state.displayName,
      ownerId: this.state.ownerId,
      sources: this.state.sources ?? [],
      bookTitles: this.state.bookTitles ?? {},
      sourceMeta: attributed(this.state.sourceMeta, this.state.ownerId),
      memberCount: Object.keys(this.state.members).length,
    };
  }

  /** Links this Group into a member's account index (AuthAgent.addGroup dedupes)
   *  and takes up the profile the account already has. */
  async indexMember(user: Identity): Promise<void> {
    await this.reconcile("indexMember", user, async () => {
      if (!this.state.members[user.id]) return;
      const auth = await getAgentByName(this.env.AuthAgent, canonicalEmail(user.email));
      const { name, avatarImageId } = await auth.addGroup(this.name, user);
      await this.setMemberProfile(user.id, name, avatarImageId);
    });
  }

  /** Carries a member's current name, role, and avatar into live note connections. */
  async projectMember(memberId: string): Promise<void> {
    await this.reconcile("projectMember", memberId, async () => {
      const member = this.state.members[memberId];
      if (!member) return;
      const notes = await getAgentByName(this.env.NoteAgent, this.name);
      await notes.updateMember(memberId, member.name, member.role, member.avatarImageId);
    });
  }
}
