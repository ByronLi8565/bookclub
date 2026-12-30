import { Schema } from "effect";
import { CustomElement } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { isNative } from "../logic/net/api.ts";
import { SESSION_IMAGE_TAG } from "../logic/net/sessionImage.ts";

const sessionImage = CustomElement.define({
  tag: SESSION_IMAGE_TAG,
  properties: {
    view: Schema.Struct({ src: Schema.String, alt: Schema.String, className: Schema.String }),
  },
  events: {},
});

/** An image the Worker serves only to a signed-in reader, such as an avatar. */
export const sessionImageView = <Message>(
  { src, alt, imageClass = "" }: { src: string; alt: string; imageClass?: string },
  h: HtmlBuilder<Message>,
): Html => {
  if (!isNative) return h.img([h.Class(imageClass), h.Src(src), h.Alt(alt)]);
  const image = sessionImage.withMessage(h);
  return image([image.View({ src, alt, className: imageClass })]);
};
