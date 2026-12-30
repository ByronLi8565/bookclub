import { Schema } from "effect";
import { CustomElement } from "foldkit";
import { NOTE_IMAGE_TAG } from "../logic/notes/noteImageElement.ts";

/** The `<note-image>` widget, as a view renders it. */
export const noteImage = CustomElement.define({
  tag: NOTE_IMAGE_TAG,
  properties: {
    view: Schema.Struct({
      src: Schema.String,
      width: Schema.Number,
      status: Schema.Literals(["uploading", "failed", "ready"]),
      readOnly: Schema.Boolean,
    }),
  },
  events: {},
});
