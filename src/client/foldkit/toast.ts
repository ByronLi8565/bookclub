import { Effect, Schema } from "effect";
import { Command, type Update } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { buttonView } from "./button.ts";

const ToastContent = {
  type: Schema.Literals(["info", "error"]),
  title: Schema.String,
  message: Schema.String,
};
const DWELL_MS = { info: 2000, error: 6000 } as const;

export const Toast = Schema.Struct({ id: Schema.String, ...ToastContent });
type Toast = typeof Toast.Type;

export const RaisedToast = m("RaisedToast", ToastContent);
export const DismissedToast = m("DismissedToast", { id: Schema.String });
export type ToastMessage = typeof RaisedToast.Type | typeof DismissedToast.Type;

/** How any slice puts a sentence on screen without holding page chrome of its own. */
const RaiseToast = Command.define("RaiseToast", {
  args: ToastContent,
  messages: [RaisedToast],
  execute: (toast) => Effect.succeed(RaisedToast(toast)),
});
export const infoToast = (title: string, message: string) =>
  RaiseToast({ type: "info", title, message });
export const errorToast = (title: string, message: string) =>
  RaiseToast({ type: "error", title, message });

const DismissToastLater = Command.define("DismissToastLater", {
  args: { id: Schema.String, dwellMs: Schema.Number },
  messages: [DismissedToast],
  execute: ({ id, dwellMs }) =>
    Effect.sleep(`${dwellMs} millis`).pipe(Effect.as(DismissedToast({ id }))),
});

export const updateToasts = (
  toasts: readonly Toast[],
  message: ToastMessage,
): Update.Return<readonly Toast[], ToastMessage> => {
  if (message._tag === "DismissedToast") return [toasts.filter(({ id }) => id !== message.id), []];
  const { type, title, message: body } = message;
  const id = crypto.randomUUID();
  return [
    [{ id, type, title, message: body }, ...toasts],
    [DismissToastLater({ id, dwellMs: DWELL_MS[type] })],
  ];
};

export const toastViewportView = <Message>(
  toasts: readonly Toast[],
  h: HtmlBuilder<Message | ToastMessage>,
): Html =>
  h.div(
    [h.Class("toast-viewport"), h.AriaLive("polite"), h.AriaAtomic(false)],
    toasts.map(({ id, type, title, message }) =>
      h.div(
        [
          h.Key(id),
          h.Class(`toast toast--${type}`),
          h.Style({ "--toast-duration": `${DWELL_MS[type]}ms` }),
        ],
        [
          h.div(
            [h.Class("toast-head")],
            [
              h.strong([], [title]),
              buttonView(
                h,
                { ariaLabel: "dismiss toast", title: "Dismiss", onClick: DismissedToast({ id }) },
                ["x"],
              ),
            ],
          ),
          h.div([h.Class("toast-body")], [h.p([], [message])]),
        ],
      ),
    ),
  );
