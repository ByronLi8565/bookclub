import * as Schema from "effect/Schema";

export const MAX_DISPLAY_NAME_LENGTH = 80;

export const ClubProfile = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  avatarImageId: Schema.optionalKey(Schema.String),
});

export interface ClubProfile extends Schema.Schema.Type<typeof ClubProfile> {}

/** `entry` with the avatar its account has, or without the key when it has none. */
export const withAvatar = <A>(
  entry: A,
  avatarImageId?: string,
): A | (A & { avatarImageId: string }) => (avatarImageId ? { ...entry, avatarImageId } : entry);

export function avatarImagePath(userId: string, imageId: string): string {
  return `/users/${encodeURIComponent(userId)}/avatar/${encodeURIComponent(imageId)}`;
}
