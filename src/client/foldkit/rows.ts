import type { Html, HtmlBuilder } from "foldkit/html";

/** A dialog's list, ruled between its rows. */
export const rowsView = <Message>(h: HtmlBuilder<Message>, rows: readonly Html[]): Html =>
  h.ul([h.Class("rows")], rows);

/** What a row is about, and the quieter lines under it. */
export const rowTextView = <Message>(
  h: HtmlBuilder<Message>,
  name: string,
  details: readonly string[] = [],
): Html =>
  h.span(
    [h.Class("row-text")],
    [
      h.span([h.Class("row-name truncate")], [name]),
      ...details
        .filter((detail) => detail !== "")
        .map((detail) => h.span([h.Class("row-detail truncate")], [detail])),
    ],
  );

/** Said where a list would be. */
export const emptyView = <Message>(h: HtmlBuilder<Message>, text: string): Html =>
  h.p([h.Class("empty"), h.Role("status")], [text]);
