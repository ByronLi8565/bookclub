import { Option } from "effect";
import { Subscription } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";

/** Needs `open`: the UA stylesheet hides a `<dialog>` without it. */
interface ModalChrome<Message> {
  readonly title: string;
  readonly className?: string;
  readonly ariaLabel?: string;
  readonly ariaModal?: boolean;
  readonly onClose: Message;
}

const MODAL_TITLE_ID = "modal-title";

export const modalView = <Message>(
  { title, className, ariaLabel, ariaModal, onClose }: ModalChrome<Message>,
  h: HtmlBuilder<Message>,
  children: readonly Html[],
): Html =>
  h.div(
    [h.Class("modal-backdrop"), h.Role("presentation")],
    [
      h.dialog(
        [
          h.Open(true),
          ...(ariaModal === undefined ? [] : [h.AriaModal(ariaModal)]),
          h.Class(className === undefined ? "modal" : `modal ${className}`),
          ...(ariaLabel === undefined
            ? [h.AriaLabelledBy(MODAL_TITLE_ID)]
            : [h.AriaLabel(ariaLabel)]),
        ],
        [
          h.div(
            [h.Class("modal-inner"), h.Role("presentation")],
            [
              h.div(
                [h.Class("modal-head")],
                [
                  h.strong([h.Id(MODAL_TITLE_ID)], [title]),
                  h.button(
                    [h.Type("button"), h.AriaLabel("close"), h.Title("Close"), h.OnClick(onClose)],
                    ["✕"],
                  ),
                ],
              ),
              ...children,
            ],
          ),
        ],
      ),
    ],
  );

export interface ModalTab<Id extends string> {
  readonly id: Id;
  readonly label: string;
  readonly title?: string;
}

export const modalTabsView = <Id extends string, Message>(
  tabs: readonly ModalTab<Id>[],
  active: Id,
  onChange: (id: Id) => Message,
  h: HtmlBuilder<Message>,
): Html =>
  h.div(
    [h.Class("pager-tabs settings-tabs")],
    tabs.map((tab) =>
      h.button(
        [
          h.Key(tab.id),
          h.Type("button"),
          h.AriaPressed(String(tab.id === active)),
          ...(tab.title === undefined ? [] : [h.Title(tab.title)]),
          h.OnClick(onChange(tab.id)),
        ],
        [tab.label],
      ),
    ),
  );

/** A press listener on the document, since handlers cannot stop one inside the
 *  modal from bubbling to the backdrop. Gate it on a modal being open. */
export const pressOutsideModalStream = <Message>(message: Message, inside = ".modal-inner") =>
  Subscription.fromEventFilterMap<PointerEvent, Message>({
    target: globalThis.document,
    type: "pointerdown",
    toMessage: (event) =>
      event.target instanceof Element && event.target.closest(inside) !== null
        ? Option.none()
        : Option.some(message),
  });

export const escapeKeyStream = <Message>(message: Message) =>
  Subscription.fromEventFilterMap<KeyboardEvent, Message>({
    target: globalThis.document,
    type: "keydown",
    toMessage: (event) => (event.key === "Escape" ? Option.some(message) : Option.none()),
  });
