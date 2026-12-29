import { expect, it } from "vitest";
import { stepExpandedPane } from "../client/logic/visibility.ts";

it.each([
  [null, "left", "right"],
  ["right", "right", null],
  [null, "right", "left"],
  ["left", "left", null],
  ["right", "left", "right"],
  ["left", "right", "left"],
] as const)(
  "from %s, stepping %s moves the desktop panes to %s",
  (current, direction, expected) => {
    expect(stepExpandedPane(current, direction)).toBe(expected);
  },
);
