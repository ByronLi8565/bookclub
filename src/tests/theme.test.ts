import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { THEME_PRESETS, ThemeTokens } from "../shared/types/theme.ts";

/** WCAG 2 relative luminance. */
const luminance = (hex: string): number => {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
};

describe("reader themes", () => {
  it("decodes saved custom themes from before the shadow token existed", () => {
    const { shadow: _shadow, ...legacyTokens } = THEME_PRESETS.default;

    expect(Schema.decodeUnknownSync(ThemeTokens)(legacyTokens).shadow).toBe("#000000");
  });

  it.each(Object.entries(THEME_PRESETS))("keeps muted text legible in %s", (_, tokens) => {
    const [darker, lighter] = [luminance(tokens.muted), luminance(tokens.background)].toSorted(
      (a, b) => a - b,
    );
    expect((lighter! + 0.05) / (darker! + 0.05)).toBeGreaterThanOrEqual(4.5);
  });
});
