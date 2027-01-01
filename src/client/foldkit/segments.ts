import type { Attribute, Html, HtmlBuilder } from "foldkit/html";
import { buttonView } from "./button.ts";

/** One stop for Tab per set; the arrow keys move between its radios. */
export const radioAttributes = <Message>(
  h: HtmlBuilder<Message>,
  key: string,
  checked: boolean,
): readonly Attribute<Message>[] => [
  h.Key(key),
  h.Role("radio"),
  h.AriaChecked(checked),
  h.Tabindex(checked ? 0 : -1),
];

export const segmentsView = <Value extends string, Message>(
  h: HtmlBuilder<Message>,
  set: {
    readonly label: string;
    readonly value: Value;
    readonly options: readonly { readonly value: Value; readonly label: string }[];
    readonly onSelect: (value: Value) => Message;
    /** Plain buttons: only a dialog moves between radios with the arrow keys. */
    readonly pressed?: boolean;
  },
): Html =>
  h.div(
    [h.Class("segments"), h.Role(set.pressed ? "group" : "radiogroup"), h.AriaLabel(set.label)],
    set.options.map(({ value, label }) =>
      buttonView(
        h,
        {
          onClick: set.onSelect(value),
          attributes: set.pressed
            ? [h.Key(value), h.AriaPressed(String(value === set.value))]
            : radioAttributes(h, value, value === set.value),
        },
        [label],
      ),
    ),
  );
