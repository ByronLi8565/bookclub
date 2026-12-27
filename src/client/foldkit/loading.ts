import type { Html, HtmlBuilder } from "foldkit/html";

export const loadingView = <Message>(h: HtmlBuilder<Message>, className: string): Html =>
  h.output(
    [h.Class(`loading ${className}`), h.AriaLive("polite"), h.AriaLabel("Loading")],
    [
      h.span(
        [h.Class("loading-text")],
        [
          "LOADING",
          h.span(
            [h.Class("loading-dots"), h.AriaHidden(true)],
            [h.span([], ["."]), h.span([], ["."]), h.span([], ["."])],
          ),
        ],
      ),
    ],
  );
