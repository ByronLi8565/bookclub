import type { Html, HtmlBuilder } from "foldkit/html";

/** Inlined, not `<img>`: an external SVG resolves `currentColor` against its own
 *  document, so the icon would ignore the theme. */
export const strokeIcon = <Message>(
  h: HtmlBuilder<Message>,
  strokeWidth: string,
  children: readonly Html[],
  size = "24",
): Html =>
  h.svg(
    [
      h.Width(size),
      h.Height(size),
      h.ViewBox("0 0 24 24"),
      h.Fill("none"),
      h.Stroke("currentColor"),
      h.StrokeWidth(strokeWidth),
      h.StrokeLinecap("round"),
      h.StrokeLinejoin("round"),
      h.AriaHidden(true),
    ],
    children,
  );

export const settingsIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  strokeIcon(h, "3", [
    h.circle([h.Cx("12"), h.Cy("12"), h.R("3")], []),
    h.path(
      [
        h.D(
          "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z",
        ),
      ],
      [],
    ),
  ]);

export const editIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  strokeIcon(h, "3", [
    h.path([h.D("M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z")], []),
  ]);

export const peopleIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  strokeIcon(
    h,
    "2.3",
    [
      h.circle([h.Cx("9"), h.Cy("8"), h.R("4")], []),
      h.path(
        [h.D("M2 21v-1a7 7 0 0 1 14 0v1M16 4.5a4 4 0 0 1 0 7M18.5 14.5A7 7 0 0 1 22 20v1")],
        [],
      ),
    ],
    "20",
  );
