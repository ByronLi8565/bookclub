import type { Html, HtmlBuilder } from "foldkit/html";

export const confirmRowView = <Message>(
  h: HtmlBuilder<Message>,
  options: {
    readonly className: string;
    readonly ariaLabel: string;
    readonly prompt: readonly (string | Html)[];
    readonly cancel: {
      readonly ariaLabel: string;
      readonly title: string;
      readonly message: Message;
    };
    readonly confirm: {
      readonly ariaLabel: string;
      readonly title: string;
      readonly message: Message;
      readonly disabled: boolean;
    };
  },
): Html =>
  h.dialog(
    [h.Open(true), h.Class(options.className), h.AriaLabel(options.ariaLabel)],
    [
      h.p([], options.prompt),
      h.div(
        [h.Class("delete-confirm-actions")],
        [
          h.button(
            [
              h.Type("button"),
              h.OnClick(options.cancel.message),
              h.AriaLabel(options.cancel.ariaLabel),
              h.Title(options.cancel.title),
            ],
            ["✕"],
          ),
          h.span([], ["|"]),
          h.button(
            [
              h.Type("button"),
              h.OnClick(options.confirm.message),
              h.AriaLabel(options.confirm.ariaLabel),
              h.Title(options.confirm.title),
              h.Disabled(options.confirm.disabled),
            ],
            ["✓"],
          ),
        ],
      ),
    ],
  );
