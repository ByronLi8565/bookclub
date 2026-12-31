import type { Html, HtmlBuilder } from "foldkit/html";
import { buttonView } from "./button.ts";

/** Asks before an action, which its button then names. */
export const confirmRowView = <Message>(
  h: HtmlBuilder<Message>,
  options: {
    readonly className: string;
    readonly ariaLabel: string;
    readonly prompt: readonly (string | Html)[];
    readonly cancel: { readonly title: string; readonly message: Message };
    readonly confirm: {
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
          buttonView(h, { onClick: options.cancel.message }, [options.cancel.title]),
          buttonView(
            h,
            {
              className: "primary-button",
              disabled: options.confirm.disabled,
              onClick: options.confirm.message,
            },
            [options.confirm.title],
          ),
        ],
      ),
    ],
  );
