import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import { EncodedHeaderText, WordCountHeader } from "../../shared/http/fields.ts";

it("carries any title through an ASCII header", () => {
  const sent = Schema.encodeSync(EncodedHeaderText)("戦争と平和 – 100%");
  expect(sent).toMatch(/^[ -~]+$/u);
  expect(Schema.decodeSync(EncodedHeaderText)(sent)).toBe("戦争と平和 – 100%");
});

it.each([
  ["1234", 1234],
  ["", null],
  ["-3", null],
  ["1.5", null],
  ["many", null],
])("reads the word count %j as %j, and refuses no upload over it", (raw, count) => {
  expect(Schema.decodeSync(WordCountHeader)(raw)).toBe(count);
});
