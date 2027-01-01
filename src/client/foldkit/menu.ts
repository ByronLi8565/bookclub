import type { Html, HtmlBuilder } from "foldkit/html";
import { buttonView } from "./button.ts";

export interface MenuItem<Message> {
  readonly text: string;
  readonly onClick: Message;
  readonly title?: string;
  readonly mark?: Html;
  readonly shortcut?: string | undefined;
  /** Given to items that are alternatives to one another. */
  readonly checked?: boolean;
  readonly disabled?: boolean;
  readonly danger?: boolean;
}

/** Each group stands apart from the one before it; what a reader may not do is null. */
export const menuView = <Message>(
  h: HtmlBuilder<Message>,
  label: string,
  groups: readonly (readonly (MenuItem<Message> | null)[])[],
  className = "menu popover",
): Html =>
  h.ul(
    [h.Class(className), h.Role("menu"), h.AriaLabel(label)],
    groups
      .map((group) => group.filter((item) => item !== null))
      .filter((group) => group.length > 0)
      .flatMap((group, section) =>
        group.map((item, index) =>
          h.li(
            [
              h.Key(`${section}:${index}`),
              h.Role("none"),
              ...(section > 0 && index === 0 ? [h.Class("menu-break")] : []),
            ],
            [
              buttonView(
                h,
                {
                  className: item.danger ? "menu-item menu-item--danger" : "menu-item",
                  title: item.title ?? item.text,
                  disabled: item.disabled,
                  onClick: item.onClick,
                  attributes:
                    item.checked === undefined
                      ? [h.Role("menuitem")]
                      : [h.Role("menuitemradio"), h.AriaChecked(item.checked)],
                },
                [
                  item.mark ?? null,
                  h.span([h.Class("truncate")], [item.text]),
                  item.shortcut === undefined ? null : h.kbd([], [item.shortcut]),
                ],
              ),
            ],
          ),
        ),
      ),
  );
