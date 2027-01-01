import { Effect, Option, Stream } from "effect";
import { Render, Subscription } from "foldkit";
import type { Attribute, Html, HtmlBuilder } from "foldkit/html";
import { buttonView } from "./button.ts";
import { closeIconView } from "./icons.ts";

/** Needs `open`: the UA stylesheet hides a `<dialog>` without it. */
interface ModalChrome<Message> {
  readonly title: string;
  readonly className?: string;
  readonly tabs?: Html;
  /** Takes the title's place, which then only names the dialog. */
  readonly lead?: Html;
  /** Fills the pane it is put in, beside a page that stays in use. */
  readonly docked?: boolean;
  readonly onClose: Message;
}

const MODAL_TITLE_ID = "modal-title";

export const modalView = <Message>(
  { title, className, tabs, lead, docked = false, onClose }: ModalChrome<Message>,
  h: HtmlBuilder<Message>,
  children: readonly (Html | null)[],
): Html => {
  const dialog = h.dialog(
    [
      // One dialog drawn into another's element would keep its focus.
      h.Key(title),
      h.Open(true),
      h.AriaModal(!docked),
      h.Tabindex(-1),
      h.Class(["modal", className, docked ? "modal--docked" : ""].filter(Boolean).join(" ")),
      lead === undefined ? h.AriaLabelledBy(MODAL_TITLE_ID) : h.AriaLabel(title),
    ],
    [
      h.div(
        [h.Class("modal-inner"), h.Role("presentation")],
        [
          h.div(
            [h.Class("modal-head")],
            [
              lead ?? h.h2([h.Id(MODAL_TITLE_ID), h.Class("modal-title truncate")], [title]),
              buttonView(
                h,
                { className: "modal-close", ariaLabel: "close", title: "Close", onClick: onClose },
                [closeIconView(h)],
              ),
              tabs ?? null,
            ],
          ),
          ...children,
        ],
      ),
    ],
  );
  return docked
    ? dialog
    : h.div([h.Key(title), h.Class("modal-backdrop"), h.Role("presentation")], [dialog]);
};

export interface ModalTab<Id extends string> {
  readonly id: Id;
  readonly label: string;
}

const tabId = (id: string): string => `modal-tab-${id}`;

export const modalTabsView = <Id extends string, Message>(
  tabs: readonly ModalTab<Id>[],
  active: Id,
  onChange: (id: Id) => Message,
  h: HtmlBuilder<Message>,
): Html =>
  h.div(
    [h.Class("modal-tabs"), h.Role("tablist")],
    tabs.map(({ id, label }) =>
      buttonView(
        h,
        {
          onClick: onChange(id),
          attributes: [
            h.Key(id),
            h.Id(tabId(id)),
            h.Role("tab"),
            h.AriaSelected(id === active),
            h.Tabindex(id === active ? 0 : -1),
          ],
        },
        [label],
      ),
    ),
  );

export const tabPanelAttributes = <Message>(
  active: string,
  h: HtmlBuilder<Message>,
): readonly Attribute<Message>[] => [
  h.Key(active),
  h.Role("tabpanel"),
  h.AriaLabelledBy(tabId(active)),
];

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

const stepFrom = <Item>(items: readonly Item[], current: number, step: number): Item | undefined =>
  items[(current + step + items.length) % items.length];

/** Moved by hand because Safari's own Tab order skips buttons. */
const keepTabInside = (event: KeyboardEvent): void => {
  const dialog =
    document.querySelector(".confirm") ?? document.querySelector(".modal-backdrop .modal");
  if (dialog === null) return;
  event.preventDefault();
  const controls = [
    ...dialog.querySelectorAll<HTMLElement>("a[href], button, input, textarea"),
  ].filter(
    (control) =>
      control.tabIndex >= 0 && !control.matches(":disabled") && control.getClientRects().length > 0,
  );
  const current = controls.findIndex((control) => control === document.activeElement);
  const step = event.shiftKey ? -1 : 1;
  stepFrom(controls, current === -1 && step === -1 ? 0 : current, step)?.focus();
};

const ARROWS = new Map([
  ["ArrowRight", 1],
  ["ArrowDown", 1],
  ["ArrowLeft", -1],
  ["ArrowUp", -1],
]);

/** Arrow keys inside a set of tabs, radios or menu items. A tab or radio is
 *  chosen as it is reached; a menu item waits for Enter. */
const moveWithinSet = (event: KeyboardEvent, step: number): void => {
  if (!(event.target instanceof Element)) return;
  const set = event.target.closest(
    ".modal :is([role='tablist'], [role='radiogroup'], [role='menu'])",
  );
  if (set === null) return;
  const items = [
    ...set.querySelectorAll<HTMLElement>("[role='tab'], [role='radio'], [role='menuitemradio']"),
  ];
  const next = stepFrom(
    items,
    items.findIndex((item) => item === event.target),
    step,
  );
  if (next === undefined) return;
  event.preventDefault();
  next.focus();
  if (set.getAttribute("role") !== "menu") next.click();
};

export const dialogKeyStream = <Message>(onEscape: Message) =>
  Subscription.fromEventFilterMap<KeyboardEvent, Message>({
    target: globalThis.document,
    type: "keydown",
    toMessage: (event) => {
      if (event.defaultPrevented || event.isComposing) return Option.none();
      if (event.key === "Escape") return Option.some(onEscape);
      const step = ARROWS.get(event.key);
      if (event.key === "Tab") keepTabInside(event);
      else if (step !== undefined) moveWithinSet(event, step);
      return Option.none();
    },
  });

/** Puts the keyboard into a dialog that has just been drawn. */
export const enterDialogStream: Stream.Stream<never> = Stream.unwrap(
  Render.afterPaint.pipe(
    Effect.andThen(() => {
      const dialog = [...document.querySelectorAll<HTMLElement>(".modal")].at(-1);
      if (dialog !== undefined && !dialog.contains(document.activeElement)) {
        const start = dialog.querySelector<HTMLElement>("[autofocus], [aria-selected='true']");
        (start ?? dialog).focus();
      }
      return Effect.succeed(Stream.never);
    }),
  ),
);

/** Hands the keyboard back to whatever opened a dialog, unless something else took it. */
export const returnFocusStream: Stream.Stream<never> = Stream.unwrap(
  Effect.acquireRelease(
    Effect.sync(() => {
      const active = document.activeElement;
      // A menu closes behind the dialog its item opened, leaving only its button.
      return active?.closest(".more-menu")?.querySelector("button") ?? active;
    }),
    (opener) =>
      Render.afterPaint.pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (document.activeElement === document.body && opener instanceof HTMLElement)
              opener.focus();
          }),
        ),
        Effect.forkDetach,
      ),
  ).pipe(Effect.as(Stream.never)),
);
