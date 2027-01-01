import type { Attribute, Html, HtmlBuilder } from "foldkit/html";

const LOOKS = {
  framed: "button",
  /** The one action a screen is for. */
  primary: "button primary-button",
  text: "text-button",
  danger: "text-button text-button--danger",
} as const;

interface ButtonOptions<Message> {
  /** For a button that stands on its own. */
  readonly look?: keyof typeof LOOKS;
  /** For one that is part of a larger control, which dresses it. */
  readonly className?: string;
  readonly title?: string | undefined;
  readonly ariaLabel?: string;
  readonly disabled?: boolean | undefined;
  /** Without one, the button submits the form it is in. */
  readonly onClick?: Message | undefined;
  readonly attributes?: readonly Attribute<Message>[];
}

export const buttonView = <Message>(
  h: HtmlBuilder<Message>,
  { look, className, title, ariaLabel, disabled, onClick, attributes = [] }: ButtonOptions<Message>,
  children: readonly (Html | string)[],
): Html => {
  const own: Attribute<Message>[] =
    onClick === undefined ? [h.Type("submit")] : [h.Type("button"), h.OnClick(onClick)];
  const classes = [look && LOOKS[look], className].filter(Boolean).join(" ");
  if (classes !== "") own.push(h.Class(classes));
  if (title !== undefined) own.push(h.Title(title));
  if (ariaLabel !== undefined) own.push(h.AriaLabel(ariaLabel));
  if (disabled !== undefined) own.push(h.Disabled(disabled));
  return h.button([...own, ...attributes], children);
};

/** For a button that shows a sign instead of words. */
export const named = (text: string) => ({ title: text, ariaLabel: text });

/** A borderless icon in the header or the progress bar. */
export const toolView = <Message>(
  h: HtmlBuilder<Message>,
  tool: {
    readonly title: string;
    readonly onClick: Message;
    readonly expanded?: boolean;
    readonly disabled?: boolean;
  },
  icon: Html | string,
): Html =>
  buttonView(
    h,
    {
      ...named(tool.title),
      className: "tool",
      disabled: tool.disabled,
      onClick: tool.onClick,
      attributes: tool.expanded === undefined ? [] : [h.AriaExpanded(tool.expanded)],
    },
    [icon],
  );
