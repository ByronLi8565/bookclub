import { Schema } from "effect";
import type { Command } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { infoCards } from "../logic/info/infoCards.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalTabsView, modalView, type ModalTab } from "./modal.ts";
import { noteBodyView } from "./noteBody.ts";

const InfoPage = Schema.Literals(["info", "release"]);
type InfoPage = typeof InfoPage.Type;

interface InfoPageTab extends ModalTab<InfoPage> {
  readonly empty: string;
}

/** One table, so a page cannot show its cards under another page's heading. */
const PAGES: readonly [InfoPageTab, InfoPageTab] = [
  { id: "info", label: "INFO", empty: "no info cards yet" },
  { id: "release", label: "RELEASE LOG", empty: "no release cards yet" },
];

/** Empty, so a `[[1]]` in a card stays literal text. */
const NO_REFS: ReadonlyMap<number, string> = new Map();

export const InfoModel = Schema.Struct({ page: InfoPage });
export type InfoModel = typeof InfoModel.Type;

export const initialInfoModel = (): InfoModel => ({ page: "info" });

export const SelectedInfoPage = m("SelectedInfoPage", { page: InfoPage });

export const InfoMessage = Schema.Union([SelectedInfoPage]);
export type InfoMessage = typeof InfoMessage.Type;

export const isInfoMessage = tagGuard(InfoMessage);

export const updateInfo = (
  model: InfoModel,
  message: InfoMessage,
): readonly [InfoModel, readonly Command.Command<InfoMessage>[]] => {
  switch (message._tag) {
    case "SelectedInfoPage":
      return [{ ...model, page: message.page }, []];
  }
};

export interface InfoViewContext<Message> {
  readonly onClose: Message;
}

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
      ...(body === "" ? [] : [noteBodyView(body, { refs: NO_REFS }, h)]),
    ],
  );

export const infoView = <Message>(
  model: InfoModel,
  { onClose }: InfoViewContext<Message>,
  h: HtmlBuilder<Message | InfoMessage>,
): Html => {
  const activePage = PAGES.find((page) => page.id === model.page) ?? PAGES[0];
  const cards = infoCards.filter((card) => card.page === model.page);

  return modalView({ title: activePage.label, className: "home-info-panel", onClose }, h, [
    h.div(
      [h.Class("modal-body note-panel home-info-cards")],
      cards.length === 0
        ? [h.p([h.Class("home-info-empty")], [activePage.empty])]
        : [
            h.ul(
              [],
              cards.map((card, index) =>
                h.li(
                  [h.Key(card.path), h.Title(card.title)],
                  [infoCardView(index + 1, card.title, card.body, h)],
                ),
              ),
            ),
          ],
    ),
    modalTabsView(PAGES, model.page, (page) => SelectedInfoPage({ page }), h, "settings-tabs"),
  ]);
};
