import type { Attribute, Html, HtmlBuilder } from "foldkit/html";

/** One line of text saved by Enter or by the ↵ beside it. */
export const textSubmitView = <Message>(
  h: HtmlBuilder<Message>,
  field: {
    readonly input: readonly Attribute<Message>[];
    readonly action: string;
    readonly disabled: boolean;
    readonly onSubmit: Message;
  },
): Html =>
  h.form(
    [h.Class("settings-text-submit-form"), h.OnSubmit(field.onSubmit)],
    [
      h.input(field.input),
      h.button(
        [
          h.Type("submit"),
          h.Class("settings-action settings-text-submit-button"),
          h.Disabled(field.disabled),
          h.AriaLabel(field.action),
          h.Title(`${field.action} (Enter)`),
        ],
        [h.span([h.AriaHidden(true)], ["↵"])],
      ),
    ],
  );
