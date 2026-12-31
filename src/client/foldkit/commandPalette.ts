import { Effect, Option, Schema } from "effect";
import { Command, Subscription } from "foldkit";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { buttonView } from "./button.ts";
import { modalView } from "./modal.ts";
import {
  CommandHistory,
  InvokedUserCommand,
  rankCommands,
  readCommandHistory,
  shortcutLabel,
  writeCommandHistory,
  type UserCommand,
} from "./userCommands.ts";

export const PaletteModel = Schema.Struct({
  /** It covers whatever overlay is up rather than replacing it. */
  open: Schema.Boolean,
  query: Schema.String,
  selected: Schema.Number,
  /** Where the pointer was last seen. Results that arrive under one at rest report a move too. */
  pointer: Schema.NullOr(Schema.String),
  history: CommandHistory,
});
export type PaletteModel = typeof PaletteModel.Type;
export const initialPaletteModel = (): PaletteModel => ({
  open: false,
  query: "",
  selected: 0,
  pointer: null,
  history: readCommandHistory(),
});

export const ToggledCommandPalette = m("ToggledCommandPalette");
export const ChangedCommandQuery = m("ChangedCommandQuery", { query: Schema.String });
export const MovedCommandSelection = m("MovedCommandSelection", { delta: Schema.Number });
export const PointedAtCommand = m("PointedAtCommand", {
  index: Schema.Number,
  pointer: Schema.String,
});
export const SelectedPaletteCommand = m("SelectedPaletteCommand");
export const CompletedPaletteAction = m("CompletedPaletteAction");
export type PaletteMessage =
  | typeof ToggledCommandPalette.Type
  | typeof ChangedCommandQuery.Type
  | typeof MovedCommandSelection.Type
  | typeof PointedAtCommand.Type
  | typeof SelectedPaletteCommand.Type
  | typeof CompletedPaletteAction.Type
  | typeof InvokedUserCommand.Type;

export const PersistCommandHistory = Command.define("PersistCommandHistory", {
  args: { history: CommandHistory },
  messages: [CompletedPaletteAction],
  execute: ({ history }) =>
    Effect.sync(() => writeCommandHistory(history)).pipe(Effect.as(CompletedPaletteAction())),
});

export const ScrollCommandSelection = Command.define("ScrollCommandSelection", {
  messages: [CompletedPaletteAction],
  execute: Effect.sync(() => {
    requestAnimationFrame(() => {
      document
        .querySelector('.command-palette [aria-selected="true"]')
        ?.scrollIntoView({ block: "nearest" });
    });
  }).pipe(Effect.as(CompletedPaletteAction())),
});

interface CommandSection<Message> {
  /** Null while searching, when relevance alone orders the results. */
  readonly title: string | null;
  readonly commands: readonly UserCommand<Message>[];
}

const RECENT_COMMANDS = 4;
const SECTIONS = ["Books", "Clubs", "This club", "Reader", "Notes", "Settings", "App"];

export const commandSections = <Message>(
  commands: readonly UserCommand<Message>[],
  { query, history }: PaletteModel,
): readonly CommandSection<Message>[] => {
  const ranked = rankCommands(commands, query, history);
  if (query.trim() !== "") return [{ title: null, commands: ranked }];
  const recent = ranked.filter(({ id }) => history[id] !== undefined).slice(0, RECENT_COMMANDS);
  const rest = commands.filter((command) => !recent.includes(command));
  return [
    { title: "Recent", commands: recent },
    ...SECTIONS.map((title) => ({
      title,
      commands: rest.filter(({ category }) => category === title),
    })),
  ].filter((section) => section.commands.length > 0);
};

export const makePaletteSubscriptions = <Model>(selectPalette: (model: Model) => PaletteModel) =>
  Subscription.make<Model, PaletteMessage>()((entry) => ({
    commandPaletteKeyboard: entry(
      { open: Schema.Boolean },
      {
        modelToDependencies: (model) => ({ open: selectPalette(model).open }),
        keepAliveEquivalence: () => true,
        dependenciesToStream: (_, readDependencies) =>
          Subscription.fromEventFilterMap<KeyboardEvent, PaletteMessage>({
            target: globalThis.document,
            type: "keydown",
            options: { capture: true },
            toMessage: (event) => {
              if (event.isComposing || event.defaultPrevented) return Option.none();
              if (
                (event.metaKey || event.ctrlKey) &&
                !event.altKey &&
                event.key.toLowerCase() === "k"
              ) {
                event.preventDefault();
                return event.repeat ? Option.none() : Option.some(ToggledCommandPalette());
              }
              if (!readDependencies().open) return Option.none();
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                return Option.some(
                  MovedCommandSelection({ delta: event.key === "ArrowDown" ? 1 : -1 }),
                );
              }
              if (
                event.key === "Enter" &&
                document.activeElement?.matches(".command-palette input")
              ) {
                event.preventDefault();
                return Option.some(SelectedPaletteCommand());
              }
              return Option.none();
            },
          }),
      },
    ),
  }));

const optionView = <Message>(
  command: UserCommand<Message>,
  index: number,
  { selected, showCategory }: { readonly selected: boolean; readonly showCategory: boolean },
  h: HtmlBuilder<Message | PaletteMessage>,
): Html => {
  const { id, title, category, detail, binding } = command;
  const beside = detail ?? (showCategory ? category : null);
  return buttonView(
    h,
    {
      className: `command-palette-option${category === "Books" ? " command-palette-option--book" : ""}`,
      ariaLabel: title,
      onClick: InvokedUserCommand({ id }),
      attributes: [
        h.Key(id),
        h.Id(`command-option-${index}`),
        h.Role("option"),
        h.Tabindex(-1),
        h.AriaSelected(selected),
        h.AriaDescription(detail === undefined ? category : `${category} · ${detail}`),
        ...(selected
          ? []
          : [
              h.OnPointerMove((x, y) =>
                Option.some<Message | PaletteMessage>(
                  PointedAtCommand({ index, pointer: `${x},${y}` }),
                ),
              ),
            ]),
      ],
    },
    [
      h.span([h.Class("command-palette-title truncate")], [title]),
      beside === null ? "" : h.span([h.Class("command-palette-detail truncate")], [beside]),
      binding === undefined ? "" : h.kbd([], [shortcutLabel(binding)]),
    ],
  );
};

export const paletteView = <Message>(
  model: PaletteModel,
  sections: readonly CommandSection<Message>[],
  onClose: Message,
  libraryNotice: string | null,
  h: HtmlBuilder<Message | PaletteMessage>,
): Html => {
  const count = sections.reduce((total, { commands }) => total + commands.length, 0);
  const selected = Math.min(model.selected, Math.max(0, count - 1));
  const notice = libraryNotice ?? (count === 0 ? "No matching commands" : null);
  const search = h.input([
    h.Class("command-palette-input"),
    h.Type("text"),
    h.Role("combobox"),
    h.AriaLabel("Search commands"),
    h.AriaExpanded(true),
    h.AriaAutocomplete("list"),
    h.AriaControls("command-palette-results"),
    ...(count === 0 ? [] : [h.AriaActiveDescendant(`command-option-${selected}`)]),
    h.Autocomplete("off"),
    h.Autofocus(true),
    h.Spellcheck(false),
    h.Placeholder("Find a book, club or action"),
    h.Value(model.query),
    h.OnInput((query) => ChangedCommandQuery({ query })),
  ]);
  let index = 0;
  return modalView(
    { title: "Command palette", className: "command-palette", lead: search, onClose },
    h,
    [
      h.div(
        [
          h.Id("command-palette-results"),
          h.Class("command-palette-results"),
          h.Role("listbox"),
          h.AriaLabel("Commands"),
        ],
        sections.map(({ title, commands }) =>
          h.div(
            [
              h.Key(title ?? "results"),
              h.Role("group"),
              ...(title === null ? [] : [h.AriaLabel(title)]),
            ],
            [
              title === null
                ? null
                : h.div([h.Class("command-palette-section"), h.AriaHidden(true)], [title]),
              ...commands.map((command) => {
                const at = index++;
                return optionView(
                  command,
                  at,
                  { selected: at === selected, showCategory: title === null || title === "Recent" },
                  h,
                );
              }),
            ],
          ),
        ),
      ),
      notice === null ? null : h.p([h.Class("command-palette-empty"), h.Role("status")], [notice]),
    ],
  );
};
