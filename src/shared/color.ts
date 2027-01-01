/** `#abc` in full, as `#aabbcc`. */
export const sixDigitHex = (hex: string): string =>
  hex.length === 4 ? hex.replaceAll(/[0-9a-f]/giu, "$&$&") : hex;

export function hexToRgb(hex: string): readonly [number, number, number] {
  const num = Number.parseInt(sixDigitHex(hex).slice(1), 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}
