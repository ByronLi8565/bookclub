import { Schema } from "effect";
import { CustomElement } from "foldkit";
import { NOTE_IMAGE_TAG } from "../logic/notes/noteImageElement.ts";

const NoteImageStatus = Schema.Literals(["uploading", "failed", "ready"]);

/**
 * The typed binding for the `<note-image>` widget's properties. A view renders
 * it through `noteImage.withMessage(h)`; the Lexical Mount writes the same
 * properties imperatively from `createDOM`/`updateDOM`, so both clients drive
 * one widget with one contract.
 */
export const noteImage = CustomElement.define({
  tag: NOTE_IMAGE_TAG,
  properties: {
    imageId: Schema.String,
    src: Schema.String,
    width: Schema.Number,
    status: NoteImageStatus,
    readOnly: Schema.Boolean,
  },
  events: {},
});
