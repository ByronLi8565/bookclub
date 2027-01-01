import type { Attribute, Html, HtmlBuilder } from "foldkit/html";

interface ButtonOptions<Message> {
  readonly className?: string;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly onClick: Message;
  readonly attributes?: readonly Attribute<Message>[];
}

/** A button that acts rather than submits, which is what HTML makes one by default. */
export const buttonView = <Message>(
  h: HtmlBuilder<Message>,
  { className, title, ariaLabel, disabled, onClick, attributes = [] }: ButtonOptions<Message>,
  children: readonly (Html | string)[],
): Html => {
  const own: Attribute<Message>[] = [h.Type("button"), h.OnClick(onClick)];
  if (className !== undefined) own.push(h.Class(className));
  if (title !== undefined) own.push(h.Title(title));
  if (ariaLabel !== undefined) own.push(h.AriaLabel(ariaLabel));
  if (disabled !== undefined) own.push(h.Disabled(disabled));
  return h.button([...own, ...attributes], children);
};

/** For a button that shows a sign instead of words. */
export const named = (text: string) => ({ title: text, ariaLabel: text });
