import type { Contents } from "epubjs";

/**
 * epub.js turns the width of a section's text into pages. Publishers park text
 * meant only for screen readers far to the left, and epub.js counts the way
 * there as pages too, all of them blank. Text read right to left does run left.
 */
export function measureOnlyShownText(contents: Contents): void {
  const { body } = contents.document;
  if (!body || contents.window.getComputedStyle(body).direction === "rtl") return;
  const textWidth = contents.textWidth.bind(contents);
  contents.textWidth = () => {
    const range = contents.document.createRange();
    range.selectNodeContents(body);
    const beforePage = Math.min(0, range.getBoundingClientRect().left + contents.window.scrollX);
    return Math.max(0, textWidth() + Math.round(beforePage));
  };
}
