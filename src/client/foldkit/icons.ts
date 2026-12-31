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

export const toolIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  strokeIcon(h, "2.3", [
    h.path(
      [
        h.D(
          "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
        ),
      ],
      [],
    ),
  ]);

export const trashIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  strokeIcon(h, "2.3", [
    h.polyline([h.Points("3 6 5 6 21 6")], []),
    h.path(
      [h.D("M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2")],
      [],
    ),
    h.line([h.X1("10"), h.Y1("11"), h.X2("10"), h.Y2("17")], []),
    h.line([h.X1("14"), h.Y1("11"), h.X2("14"), h.Y2("17")], []),
  ]);

const pathIconView = <Message>(
  h: HtmlBuilder<Message>,
  strokeWidth: string,
  paths: readonly string[],
): Html =>
  strokeIcon(
    h,
    strokeWidth,
    paths.map((d) => h.path([h.D(d)], [])),
    "20",
  );

export const searchIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  pathIconView(h, "2.4", ["M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0z", "M15.5 15.5 21 21"]);

export const bookmarkIconView = <Message>(h: HtmlBuilder<Message>, color: string | null): Html =>
  strokeIcon(
    h,
    "2.2",
    [
      h.path(
        [h.D("M6 3h12v18l-6-4-6 4z"), ...(color === null ? [] : [h.Fill(color), h.Stroke(color)])],
        [],
      ),
    ],
    "20",
  );

export const notesPaneIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  pathIconView(h, "2.2", ["M3 4h18v16H3z", "M14 4v16"]);

export const filterIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  pathIconView(h, "2.2", ["M3 5h18M7 12h10M10 19h4"]);

export const listIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  pathIconView(h, "2.4", ["M9 6h12M9 12h12M9 18h12", "M3.5 6h.01M3.5 12h.01M3.5 18h.01"]);

export const moreIconView = <Message>(h: HtmlBuilder<Message>): Html =>
  pathIconView(h, "3.4", ["M5 12h.01M12 12h.01M19 12h.01"]);

export const arrowIconView = <Message>(
  h: HtmlBuilder<Message>,
  direction: "left" | "right",
): Html =>
  pathIconView(h, "2.2", [direction === "left" ? "M20 12H4m6-6-6 6 6 6" : "M4 12h16m-6-6 6 6-6 6"]);
