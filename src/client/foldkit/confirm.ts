import { Effect, Option, Stream } from "effect";
import type { Html, HtmlBuilder } from "foldkit/html";
import { buttonView } from "./button.ts";

/** Takes the keyboard while it asks, which also scrolls it into sight, and hands it back after. */
const holdKeyboard = {
  name: "HoldKeyboard",
  f: (element: Element): Stream.Stream<never> =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.sync(() => {
          const opener = document.activeElement;
          const field = element.querySelector("input") ?? element;
          if (field instanceof HTMLElement) field.focus();
          return opener;
        }),
        (opener) =>
          Effect.sync(() => {
            if (document.activeElement === document.body && opener instanceof HTMLElement)
              opener.focus();
          }),
      ).pipe(Effect.as(Stream.never)),
    ),
};

/** Asks before what cannot be undone. Hangs off the nearest positioned element. */
export const confirmView = <Message>(
  h: HtmlBuilder<Message>,
  ask: {
    readonly prompt: string;
    readonly action: string;
    readonly disabled?: boolean;
    /** For one asked from the foot of a dialog. */
    readonly above?: boolean;
    readonly decline?: string;
    /** For a question nobody asked for, which leaves the keyboard where it is. */
    readonly unprompted?: boolean;
    readonly onConfirm: Message;
    readonly onCancel: Message;
  },
  details: readonly Html[] = [],
): Html =>
  h.dialog(
    [
      h.Key("confirm"),
      h.Open(true),
      h.Tabindex(-1),
      h.Class(
        `confirm popover${ask.above ? " popover--above" : ""}${ask.unprompted ? " confirm--corner" : ""}`,
      ),
      h.AriaLabel(ask.prompt),
      ...(ask.unprompted ? [] : [h.OnMount(holdKeyboard)]),
      h.OnKeyDownPreventDefault((key) =>
        key === "Escape" ? Option.some(ask.onCancel) : Option.none(),
      ),
    ],
    [
      h.p([], [ask.prompt]),
      ...details,
      h.div(
        [h.Class("confirm-actions")],
        [
          buttonView(h, { look: "framed", onClick: ask.onCancel }, [ask.decline ?? "Cancel"]),
          buttonView(h, { look: "primary", disabled: ask.disabled, onClick: ask.onConfirm }, [
            ask.action,
          ]),
        ],
      ),
    ],
  );
