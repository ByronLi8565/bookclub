import { describe, expect, it } from "vitest";
import type { PDFPageProxy } from "pdfjs-dist";
import { JSDOM } from "jsdom";
import { quoteForRange } from "../client/logic/notes/highlights.ts";
import { pageGeometry } from "../client/logic/sources/pdf.ts";

function textPage(
  items: Array<{ str: string; x?: number; y?: number }>,
  viewBox: [number, number, number, number] = [0, 0, 100, 100],
): PDFPageProxy {
  const [pageX, pageY, right, top] = viewBox;
  const width = right - pageX;
  const height = top - pageY;
  // SAFETY: pageGeometry only calls the two PDFPageProxy methods supplied here.
  return {
    getTextContent: () =>
      Promise.resolve({
        items: items.map((item) => ({
          str: item.str,
          transform: [1, 0, 0, 1, item.x ?? 0, item.y ?? 0],
          width: item.str.length,
          height: 1,
        })),
      }),
    getViewport: () => ({
      width,
      height,
      convertToViewportPoint: (x: number, y: number) => [x - pageX, top - y],
    }),
  } as PDFPageProxy;
}

/** Selects from `start` in the first match to `end` in the last one. */
const selectText = (html: string, selector: string, start: number, end: number): Range => {
  const { document } = new JSDOM(`<body><div>${html}</div></body>`).window;
  const nodes = [...document.querySelectorAll(selector)].map((element) => element.firstChild!);
  const range = document.createRange();
  range.setStart(nodes[0]!, start);
  range.setEnd(nodes.at(-1)!, end);
  return range;
};

describe("PDF text extraction", () => {
  it("keeps geometry offsets aligned with inserted boundary spaces", async () => {
    const geometry = await pageGeometry(textPage([{ str: "civilised" }, { str: "form" }]));

    expect(geometry.text).toBe("civilised form");
    expect(geometry.runs.map((run) => run.start)).toEqual([0, 10]);
  });

  it("does not add duplicate spaces around whitespace-only items", async () => {
    const { text } = await pageGeometry(textPage([{ str: "one" }, { str: " " }, { str: "two" }]));

    expect(text).toBe("one two");
  });

  it.each([
    [
      "inserts spaces between selected PDF text layer spans",
      "pdf-text",
      "What is the chief element",
    ],
    ["keeps EPUB quote extraction unchanged", "epub-cfi", "What isthe chief element"],
  ] as const)("%s", (_behavior, kind, exact) => {
    const range = selectText("<span>What is</span><span>the chief element</span>", "span", 0, 17);
    expect(quoteForRange(range, kind).exact).toBe(exact);
  });

  it("preserves ordinary same-node selections", () => {
    const range = selectText("<p>What is the chief element</p>", "p", 5, 17);
    expect(quoteForRange(range, "pdf-text").exact).toBe("is the chief");
  });

  it("positions page geometry relative to a non-zero PDF page origin", async () => {
    const geometry = await pageGeometry(
      textPage([{ str: "dragoman", x: 34, y: 46 }], [24, 36, 124, 136]),
    );

    expect(geometry.runs[0]).toMatchObject({ x: 0.1, y: 0.89, width: 0.08, height: 0.01 });
  });
});
