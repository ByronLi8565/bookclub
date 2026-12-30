import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { signature } from "./domSignature.ts";

export * from "./render.ts";

const SIGNATURES = join(import.meta.dirname, "signatures");

const pathFor = (name: string): string => join(SIGNATURES, `${name}.txt`);

/** `RECORD_PARITY=1` blesses what renders now instead of asserting, so the diff of
 *  `signatures/` is the review. */
export const expectRecordedParity = (name: string, foldkit: Element): void => {
  const current = signature(foldkit);
  if (process.env.RECORD_PARITY === "1") {
    writeFileSync(pathFor(name), current, "utf8");
    return;
  }
  expect(current).toBe(readFileSync(pathFor(name), "utf8"));
};
