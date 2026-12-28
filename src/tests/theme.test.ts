import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { THEME_PRESETS, ThemeTokens } from "../shared/types/theme.ts";

describe("reader themes", () => {
  it("decodes saved custom themes from before the shadow token existed", () => {
    const { shadow: _shadow, ...legacyTokens } = THEME_PRESETS.default;

    expect(Schema.decodeUnknownSync(ThemeTokens)(legacyTokens).shadow).toBe("#000000");
  });
});
