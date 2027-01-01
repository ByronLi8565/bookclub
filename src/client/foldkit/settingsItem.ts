import type { Html, HtmlBuilder } from "foldkit/html";

export const settingsHeadingView = <Message>(h: HtmlBuilder<Message>, text: string): Html =>
  h.h3([h.Class("settings-item-head")], [text]);

export const settingsItemView = <Message>(
  h: HtmlBuilder<Message>,
  heading: string,
  controls: readonly Html[],
): Html => h.section([h.Class("settings-item")], [settingsHeadingView(h, heading), ...controls]);
