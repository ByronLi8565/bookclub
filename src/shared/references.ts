const REFERENCE_SOURCE = "\\[\\[(\\d+)\\]\\]";

export const REFERENCE_PATTERN = new RegExp(REFERENCE_SOURCE, "gu");
export const REFERENCE_IMPORT = new RegExp(REFERENCE_SOURCE, "u");
export const REFERENCE_TYPING = new RegExp(`${REFERENCE_SOURCE}$`, "u");

export function extractReferences(body: string): number[] {
  return Array.from(body.matchAll(REFERENCE_PATTERN), (match) => Number(match[1]));
}
