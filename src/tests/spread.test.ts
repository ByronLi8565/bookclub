import { describe, expect, it } from "vitest";
import {
  cropBox,
  MIN_SPREAD_PANE_WIDTH,
  SPREAD_GUTTER_PX,
  spreadFits,
  spreadPages,
  spreadStart,
} from "../client/logic/reader/pdfSpread.ts";

// The viewport width at which two panes each exactly hit the minimum width.
const FITS_WIDTH = MIN_SPREAD_PANE_WIDTH * 2 + SPREAD_GUTTER_PX;

describe("spreadFits", () => {
  it("never spreads in single-page layout", () => {
    expect(spreadFits("single", 500, 4000)).toBe(false);
  });

  it("never spreads a one-page document", () => {
    expect(spreadFits("auto", 1, 4000)).toBe(false);
  });

  it("spreads when auto and the viewport is wide enough", () => {
    expect(spreadFits("auto", 2, FITS_WIDTH)).toBe(true);
    expect(spreadFits("auto", 300, 1400)).toBe(true);
  });

  it("falls back to single page when each pane would be too narrow", () => {
    expect(spreadFits("auto", 300, FITS_WIDTH - 1)).toBe(false);
    expect(spreadFits("auto", 300, 390)).toBe(false); // phone-width
  });
});

describe("cropBox", () => {
  const pageW = 600;
  const pageH = 800;
  const pad = 10;

  it("crops to text bounds with padding on each cropped side", () => {
    const crop = cropBox({ minX: 0.1, maxX: 0.9 }, { minY: 0.2, maxY: 0.8 }, pageW, pageH, pad);
    expect(crop.left).toBe(0.1 * pageW - pad); // 50
    expect(crop.top).toBe(0.2 * pageH - pad); // 150
    expect(crop.width).toBe(0.8 * pageW + 2 * pad); // 500
    expect(crop.height).toBe(0.6 * pageH + 2 * pad); // 500
  });

  it("never pads past the page edges", () => {
    const crop = cropBox({ minX: 0, maxX: 1 }, { minY: 0, maxY: 1 }, pageW, pageH, pad);
    expect(crop).toEqual({ left: 0, top: 0, width: pageW, height: pageH });
  });

  it("leaves an axis full when its bounds are null (scanned page)", () => {
    const crop = cropBox(null, { minY: 0.25, maxY: 0.75 }, pageW, pageH, pad);
    expect(crop.left).toBe(0);
    expect(crop.width).toBe(pageW);
    expect(crop.top).toBe(0.25 * pageH - pad);
    expect(crop.height).toBe(0.5 * pageH + 2 * pad);
  });

  it("returns the whole page when both axes are null (single-page mode)", () => {
    expect(cropBox(null, null, pageW, pageH, pad)).toEqual({
      left: 0,
      top: 0,
      width: pageW,
      height: pageH,
    });
  });
});

describe("spreadStart", () => {
  it.each([
    ["is the identity when spreads are disabled", false, [1, 2, 3, 4, 17], [1, 2, 3, 4, 17]],
    ["keeps the cover (page 1) alone", true, [1], [1]],
    ["snaps to the even left page of each opening", true, [2, 3, 4, 5], [2, 2, 4, 4]],
    ["clamps a zero page to 1", true, [0], [1]],
    ["clamps a negative page to 1", false, [-3], [1]],
  ])("%s", (_rule, enabled, pages, starts) => {
    expect(pages.map((page) => spreadStart(page, enabled))).toEqual(starts);
  });
});

describe("spreadPages", () => {
  // 10 pages: cover [1], (2,3)…(8,9), then [10] alone.
  it.each([
    ["returns a single page when disabled", 4, false, [4]],
    ["keeps the cover solo", 1, true, [1]],
    ["pairs the first interior opening", 2, true, [2, 3]],
    ["pairs a later interior opening", 4, true, [4, 5]],
    ["leaves a trailing odd page solo", 10, true, [10]],
  ])("%s", (_rule, left, enabled, pages) => {
    expect(spreadPages(left, enabled, 10)).toEqual(pages);
  });
});
