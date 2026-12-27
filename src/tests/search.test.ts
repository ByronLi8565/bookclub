// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import {
  expandToWordBoundaries,
  findAllRanges,
  scanText,
} from "../client/logic/notes/highlights.ts";

describe("scanText", () => {
  it("returns no matches for an empty query", () => {
    expect(scanText("the quick brown fox", "")).toEqual([]);
  });

  it("returns no matches when the query is absent", () => {
    expect(scanText("the quick brown fox", "cat")).toEqual([]);
  });

  it("finds a single match with its start offset", () => {
    const [match, ...rest] = scanText("the quick brown fox", "brown");
    expect(rest).toEqual([]);
    expect(match?.start).toBe(10);
    expect(match?.excerpt).toBe("the quick brown fox");
  });

  it("matches case-insensitively while preserving original-case excerpts", () => {
    const [match] = scanText("The Quick Brown Fox", "brown");
    expect(match?.start).toBe(10);
    expect(match?.excerpt).toBe("The Quick Brown Fox");
  });

  it("finds every non-overlapping occurrence in reading order", () => {
    const matches = scanText("ababab", "ab");
    expect(matches.map((m) => m.start)).toEqual([0, 2, 4]);
  });

  it("does not report overlapping matches", () => {
    expect(scanText("aaa", "aa").map((m) => m.start)).toEqual([0]);
  });

  it("collapses whitespace and trims the excerpt to a single line", () => {
    const [match] = scanText("alpha\n\t  needle   beta", "needle");
    expect(match?.excerpt).toBe("alpha needle beta");
  });

  it("clips excerpt context to 40 chars on each side", () => {
    const left = "x".repeat(60);
    const right = "y".repeat(60);
    const [match] = scanText(`${left}NEEDLE${right}`, "needle");
    expect(match?.excerpt).toBe(`${"x".repeat(40)}NEEDLE${"y".repeat(40)}`);
  });

  it("keeps offsets on the original text past a letter whose lowercase is longer", () => {
    expect(scanText("İstanbul brown", "brown").map((m) => m.start)).toEqual([9]);
    expect(scanText("İİİİ cat İstanbul", "istanbul").map((m) => m.start)).toEqual([9]);
    expect(scanText("in istanbul", "İSTANBUL").map((m) => m.start)).toEqual([3]);
  });
});

const page = (html: string): Document => new DOMParser().parseFromString(html, "text/html");

describe("findAllRanges", () => {
  it("returns the matched text itself past a letter whose lowercase is longer", () => {
    const hits = findAllRanges(page("<p>İİİİ</p><p>a cat</p>"), "cat");
    expect(hits.map(({ range }) => range.toString())).toEqual(["cat"]);
  });

  it("starts a hit in the text that holds it, not at the end of the text before", () => {
    const [hit] = findAllRanges(page("<p>aaa</p><p>needle x</p>"), "needle");
    expect(hit?.range.startContainer.textContent).toBe("needle x");
    expect(hit?.range.startOffset).toBe(0);
    expect(hit?.range.toString()).toBe("needle");
  });
});

describe("expandToWordBoundaries", () => {
  const expand = (start: number, end: number): string => {
    const doc = page("hello world");
    const text = doc.body.firstChild!;
    const range = doc.createRange();
    range.setStart(text, start);
    range.setEnd(text, end);
    return expandToWordBoundaries(range).toString();
  };

  it("completes a word the selection cuts through", () => {
    expect(expand(2, 4)).toBe("hello");
    expect(expand(3, 8)).toBe("hello world");
  });

  it("leaves the neighbouring word alone when the selection ends on a space", () => {
    expect(expand(0, 6)).toBe("hello ");
    expect(expand(5, 11)).toBe(" world");
  });

  it("does not reach into a paragraph the selection only touches", () => {
    const doc = page("<p>first</p><p>second</p>");
    const [first, second] = doc.querySelectorAll("p");
    const range = doc.createRange();
    range.setStart(first!.firstChild!, 0);
    range.setEnd(second!.firstChild!, 0);
    expect(expandToWordBoundaries(range).toString()).toBe("first");
  });
});
