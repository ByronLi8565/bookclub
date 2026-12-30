import { THEME_TOKEN_KEYS, resolveThemeTokens, type Appearance } from "../../shared/types/theme.ts";

/** Also called before the runtime mounts, so the default theme never flashes. */
export function applyTheme(appearance: Appearance): void {
  const tokens = resolveThemeTokens(appearance);
  const root = document.documentElement.style;
  for (const key of THEME_TOKEN_KEYS) {
    root.setProperty(`--color-${key}`, tokens[key]);
  }
}
