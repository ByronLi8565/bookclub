import { expect, it } from "vitest";
import { selectStaleBackups, type RetainableBackup } from "../server/backupRetention.ts";

const NOW = Date.parse("2026-06-30T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function at(ageMs: number, key: string): RetainableBackup {
  return { key, uploaded: NOW - ageMs };
}

it.each([
  [
    "keeps every snapshot from the last 24h",
    [at(1 * HOUR, "a"), at(12 * HOUR, "b"), at(23 * HOUR, "c")],
    [],
  ],
  [
    "keeps only the newest snapshot per day in the 1-7 day tier",
    [at(3 * DAY + 2 * HOUR, "newer"), at(3 * DAY + 8 * HOUR, "older")],
    ["older"],
  ],
  [
    "keeps only the newest snapshot per week in the 7-30 day tier",
    [at(15 * DAY, "newer"), at(15 * DAY + 3 * HOUR, "older")],
    ["older"],
  ],
  ["deletes everything older than 30 days", [at(31 * DAY, "x"), at(90 * DAY, "y")], ["x", "y"]],
  [
    "retains across tiers without dropping representatives",
    [at(2 * HOUR, "recent"), at(2 * DAY, "day"), at(20 * DAY, "week"), at(45 * DAY, "too-old")],
    ["too-old"],
  ],
])("%s", (_, backups, stale) => {
  expect(selectStaleBackups(backups, NOW).toSorted()).toEqual(stale);
});
