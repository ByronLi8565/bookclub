import { Schema } from "effect";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { infoCards } from "../logic/info/infoCards.ts";
import { modalTabsView, modalView, tabPanelAttributes, type ModalTab } from "./modal.ts";
import { noteBodyView } from "./noteBody.ts";

export const InfoPage = Schema.Literals(["info", "release"]);
type InfoPage = typeof InfoPage.Type;

const PAGES: readonly ModalTab<InfoPage>[] = [
  { id: "info", label: "Guide" },
  { id: "release", label: "Release log" },
];

/** Empty, so a `[[1]]` in a card stays literal text. */
const NO_REFS: ReadonlyMap<number, string> = new Map();

export const SelectedInfoPage = m("SelectedInfoPage", { page: InfoPage });

const infoCardView = <Message>(
  seq: number,
  title: string,
  body: string,
  h: HtmlBuilder<Message>,
): Html =>
  h.div(
    [h.Class("note")],
    [
      h.div(
        [h.Class("note-header")],
        [
          h.div(
            [h.Class("note-head")],
            [
              h.span([h.Class("note-seq")], [String(seq)]),
              h.div([h.Class("quote truncate")], [title]),
            ],
          ),
        ],
      ),
      body === "" ? null : noteBodyView(body, { refs: NO_REFS }, h),
    ],
  );

export const infoView = <Message>(
  page: InfoPage,
  onClose: Message,
  h: HtmlBuilder<Message | typeof SelectedInfoPage.Type>,
): Html =>
  modalView(
    {
      title: "About",
      className: "modal--panel home-info-panel",
      tabs: modalTabsView(PAGES, page, (id) => SelectedInfoPage({ page: id }), h),
      onClose,
    },
    h,
    [
      h.div(
        [h.Class("modal-body note-panel home-info-cards"), ...tabPanelAttributes(page, h)],
        [
          h.ul(
            [],
            infoCards
              .filter((card) => card.page === page)
              .map((card, index) =>
                h.li([h.Key(card.path)], [infoCardView(index + 1, card.title, card.body, h)]),
              ),
          ),
        ],
      ),
    ],
  );
