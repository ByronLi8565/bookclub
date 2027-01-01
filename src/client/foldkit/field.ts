import type { Attribute, Html, HtmlBuilder } from "foldkit/html";
import { buttonView } from "./button.ts";

interface Field<Message> {
  /** Left out where a `<label>` names it. */
  readonly label?: string;
  readonly value: string;
  readonly onInput: (value: string) => Message;
  readonly attributes?: readonly Attribute<Message>[];
}

export const fieldView = <Message>(
  h: HtmlBuilder<Message>,
  { label, value, onInput, attributes = [] }: Field<Message>,
): Html =>
  h.input([
    h.Class("field"),
    ...(label === undefined ? [] : [h.AriaLabel(label)]),
    ...attributes,
    h.Value(value),
    h.OnInput(onInput),
  ]);

/** A field and the button that submits it. */
export const joinedFieldView = <Message>(
  h: HtmlBuilder<Message>,
  field: Field<Message>,
  submit: { readonly text: string; readonly title?: string; readonly disabled: boolean },
): Html =>
  h.div(
    [h.Class("joined-field")],
    [
      fieldView(h, field),
      buttonView(h, { look: "primary", title: submit.title, disabled: submit.disabled }, [
        submit.text,
      ]),
    ],
  );
