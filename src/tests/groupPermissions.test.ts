import { expect, it } from "vitest";
import { GroupAction, permits } from "../shared/groupPermissions.ts";
import { GroupRole } from "../shared/types/groups.ts";

const VISITOR = [GroupAction.ViewClub, GroupAction.ReadBook];
const MEMBER = [
  ...VISITOR,
  GroupAction.CreateNote,
  GroupAction.UploadNoteImage,
  GroupAction.InviteMember,
  GroupAction.UploadBook,
  GroupAction.DeleteOwnBook,
  GroupAction.EditOwnBookMetadata,
];
const OWNER = Object.values(GroupAction);
const OWNER_ONLY = new Set<GroupAction>([
  GroupAction.ChangeAdminRole,
  GroupAction.ManageBackups,
  GroupAction.HideNoteForClub,
  GroupAction.DeleteClub,
]);
const ADMIN = OWNER.filter((action) => !OWNER_ONLY.has(action));

it.each([
  ["visitors only read", GroupRole.Visitor, VISITOR],
  ["members contribute without administering", GroupRole.Member, MEMBER],
  ["admins do everything except owner-level actions", GroupRole.Admin, ADMIN],
  ["owners do everything", GroupRole.Owner, OWNER],
])("%s", (_, role, allowed) => {
  expect(OWNER.filter((action) => permits(role, action)).toSorted()).toEqual(allowed.toSorted());
});
