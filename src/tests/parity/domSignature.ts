/**
 * A structural signature of a rendered tree: the part of the DOM the
 * stylesheets and assistive technology actually key off, with everything a
 * renderer is free to differ about stripped out.
 *
 * Two trees with the same signature are the same user interface. That is the
 * whole claim the parity tests make, so what this file chooses to keep is the
 * definition of "parity" for this migration.
 */

/** Attributes that change what a control *is*. Anything outside this list —
 *  ids, keys, inline styles, data hooks, values — is a renderer's own business. */
const SIGNIFICANT_ATTRIBUTES = [
  "type",
  "role",
  "aria-label",
  "aria-labelledby",
  "aria-describedby",
  "aria-expanded",
  "aria-hidden",
  "aria-pressed",
  "aria-live",
  "aria-atomic",
  "aria-current",
  "aria-selected",
  "aria-checked",
  "aria-modal",
  "aria-haspopup",
  "title",
  "placeholder",
  "disabled",
  "readonly",
  "checked",
  "open",
  "alt",
  "accept",
  "multiple",
  "colspan",
  "for",
  "name",
  "src",
  "href",
] as const;

const classSignature = (element: Element): string => {
  const names = [...element.classList].toSorted();
  return names.length === 0 ? "" : `.${names.join(".")}`;
};

const attributeSignature = (element: Element): string => {
  const parts: string[] = [];
  for (const name of SIGNIFICANT_ATTRIBUTES) {
    const value = element.getAttribute(name);
    if (value === null) continue;
    // A boolean attribute is present or absent; "" and "true" state the same fact.
    parts.push(value === "" || value === "true" ? name : `${name}=${value}`);
  }
  return parts.length === 0 ? "" : `[${parts.join(" ")}]`;
};

const textOf = (node: Node): string => (node.textContent ?? "").replaceAll(/\s+/gu, " ").trim();

const walk = (node: Node, depth: number, lines: string[]): void => {
  const indent = "  ".repeat(depth);
  if (node.nodeType === Node.TEXT_NODE) {
    const text = textOf(node);
    if (text !== "") lines.push(`${indent}"${text}"`);
    return;
  }
  if (!(node instanceof Element)) return;
  const tag = node.tagName.toLowerCase();
  lines.push(`${indent}${tag}${classSignature(node)}${attributeSignature(node)}`);
  for (const child of node.childNodes) walk(child, depth + 1, lines);
};

/** The signature of an element's children, so the harness's own wrapper never
 *  shows up in the comparison. */
export const signature = (root: Element): string => {
  const lines: string[] = [];
  for (const child of root.childNodes) walk(child, 0, lines);
  return lines.join("\n");
};
