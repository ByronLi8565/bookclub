/**
 * How long snapshots are kept. Pure arithmetic over keys and timestamps, with
 * no Worker runtime behind it, so it can be exercised directly in a unit test —
 * which is what lets `backup.ts` reach for `agents` at the top of the file like
 * every other server module.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Past the first day, each tier keeps the newest snapshot of every bucket. */
const TIERS = [
  { maxAge: 7 * DAY_MS, bucketMs: DAY_MS },
  { maxAge: 30 * DAY_MS, bucketMs: 7 * DAY_MS },
];

export interface RetainableBackup {
  key: string;
  uploaded: number;
}

// Tiered retention: keep every snapshot from the last 24h, then one per
// calendar-day bucket for the past week, one per 7-day bucket for the past
// month, and discard anything older. Returns the keys that should be deleted.
export function selectStaleBackups(backups: RetainableBackup[], now: number): string[] {
  const newestFirst = backups.toSorted((a, b) => b.uploaded - a.uploaded);
  const kept = new Set<string>();
  const stale: string[] = [];

  for (const backup of newestFirst) {
    const age = now - backup.uploaded;
    if (age < DAY_MS) continue;
    const tier = TIERS.find(({ maxAge }) => age < maxAge);
    const bucket = tier && `${tier.bucketMs}:${Math.floor(backup.uploaded / tier.bucketMs)}`;
    if (bucket === undefined || kept.has(bucket)) stale.push(backup.key);
    else kept.add(bucket);
  }
  return stale;
}
