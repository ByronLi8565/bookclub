import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

export const ThemeId = Schema.Literals([
  "default",
  "dark",
  "sepia",
  "paper",
  "low-contrast",
  "custom",
]);
export type ThemeId = typeof ThemeId.Type;

export const ThemeTokens = Schema.Struct({
  background: Schema.String,
  text: Schema.String,
  muted: Schema.String,
  border: Schema.String,
  // Older saved custom themes predate this token; decoding supplies the same
  // black shadow the UI historically derived from its text color.
  shadow: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("#000000"))),
  link: Schema.String,
  highlight: Schema.String,
  danger: Schema.String,
  success: Schema.String,
  warning: Schema.String,
});
export interface ThemeTokens extends Schema.Schema.Type<typeof ThemeTokens> {}
export const THEME_TOKEN_KEYS = Struct.keys(ThemeTokens.fields);
export const ThemeTokenKey = Schema.Literals(THEME_TOKEN_KEYS);
export type ThemeTokenKey = typeof ThemeTokenKey.Type;

type BuiltinThemeId = Exclude<ThemeId, "custom">;

export const THEME_PRESETS = {
  default: {
    background: "#ffffff",
    text: "#000000",
    muted: "#6b6b6b",
    border: "#000000",
    shadow: "#000000",
    link: "#0000ee",
    highlight: "#ffe600",
    danger: "#d60000",
    success: "#2ecc40",
    warning: "#c77800",
  },
  dark: {
    background: "#242424",
    text: "#f2f2f2",
    muted: "#9a9a9a",
    border: "#4a4a4a",
    shadow: "#242424",
    link: "#8ab4ff",
    highlight: "#8a7300",
    danger: "#ff6b6b",
    success: "#4bd671",
    warning: "#e0a339",
  },
  sepia: {
    background: "#f4ecd8",
    text: "#3a3226",
    muted: "#746548",
    border: "#3a3226",
    shadow: "#3a3226",
    link: "#5b4636",
    highlight: "#e8d27a",
    danger: "#9a3324",
    success: "#4c7a3f",
    warning: "#b4541b",
  },
  paper: {
    background: "#faf7f0",
    text: "#2b2b2b",
    muted: "#6b6962",
    border: "#2b2b2b",
    shadow: "#2b2b2b",
    link: "#1c5fa8",
    highlight: "#f5e28a",
    danger: "#b3261e",
    success: "#356b3a",
    warning: "#a8681a",
  },
  "low-contrast": {
    background: "#e8e8e8",
    text: "#3d3d3d",
    muted: "#636363",
    border: "#8f8f8f",
    shadow: "#8f8f8f",
    link: "#4361a8",
    highlight: "#d8cf9a",
    danger: "#a85a52",
    success: "#5c8a5f",
    warning: "#9c7c40",
  },
} satisfies Record<BuiltinThemeId, ThemeTokens>;

export const THEME_LABELS = {
  default: "Default",
  dark: "Dark",
  sepia: "Sepia",
  paper: "Paper",
  "low-contrast": "Low contrast",
  custom: "Custom",
} satisfies Record<ThemeId, string>;

export const Appearance = Schema.Struct({
  themeId: ThemeId,
  customColors: Schema.optionalKey(ThemeTokens),
});
export interface Appearance extends Schema.Schema.Type<typeof Appearance> {}

export const DEFAULT_APPEARANCE: Appearance = { themeId: "default" };

/** What's actually painted: a preset's fixed map, or the reader's own colors
 *  once they've saved a custom config. */
export const resolveThemeTokens = (appearance: Appearance): ThemeTokens =>
  appearance.themeId === "custom"
    ? (appearance.customColors ?? THEME_PRESETS.default)
    : THEME_PRESETS[appearance.themeId];

export const isHexColor = (value: string): boolean =>
  /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/u.test(value);
