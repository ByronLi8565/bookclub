import { Option } from "effect";
import type { Attribute, Html, HtmlBuilder } from "foldkit/html";

/** Text opened for editing in place: Enter or leaving the field keeps it, Escape does not. */
export const inlineEditView = <Message>(
  h: HtmlBuilder<Message>,
  field: {
    readonly className: string;
    readonly label: string;
    readonly value: string;
    readonly attributes?: readonly Attribute<Message>[];
    readonly onInput: (value: string) => Message;
    readonly onCommit: Message;
    readonly onCancel: Message;
  },
): Html =>
  h.input([
    h.Class(field.className),
    h.Autofocus(true),
    h.AriaLabel(field.label),
    h.Value(field.value),
    h.OnInput(field.onInput),
    h.OnBlur(field.onCommit),
    h.OnKeyDownPreventDefault((key) => {
      if (key === "Enter") return Option.some(field.onCommit);
      return key === "Escape" ? Option.some(field.onCancel) : Option.none();
    }),
    ...(field.attributes ?? []),
  ]);
