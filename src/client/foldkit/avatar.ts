import type { Html, HtmlBuilder } from "foldkit/html";
import { avatarImagePath } from "../../shared/types/profiles.ts";
import { sessionImageView } from "./sessionImage.ts";

export interface AvatarPerson {
  readonly id: string;
  readonly name: string;
  readonly avatarImageId?: string | undefined;
}

/** Someone's picture, or their initial, naming them on hover. Whatever holds it sets
 *  `--avatar-size` and says the name to screen readers. */
export const avatarView = <Message>(
  { id, name, avatarImageId }: AvatarPerson,
  h: HtmlBuilder<Message>,
  isOnline = false,
): Html =>
  h.span(
    [h.Key(id), h.Class("avatar"), h.Title(name), h.AriaHidden(true)],
    [
      avatarImageId === undefined
        ? name.slice(0, 1).toUpperCase()
        : sessionImageView({ src: avatarImagePath(id, avatarImageId), alt: "" }, h),
      isOnline ? h.span([h.Class("presence-pip")], []) : null,
    ],
  );
